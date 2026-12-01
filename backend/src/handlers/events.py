"""Exam event routes, examiners only (RN016).

- ``GET /events``: list, most recent first (§ 6.5).
- ``POST /events``: create (``status`` defaults to ``OPEN``, ``profile_id`` to
  the main requirement profile).
- ``GET /events/{id}``: read one event.
- ``PUT /events/{id}``: edit ``name`` and ``status`` (reopening is allowed;
  closing an open event only without exams in progress, #198);
  ``exam_date`` is immutable; ``profile_id`` changes only while the event has
  no exams.
- ``DELETE /events/{id}``: remove an event without exams.

The event chooses the requirement profile of its exam sheets (#144, decision
of 2026-11-12): the profile must exist (404) and be ``READY`` (409).

Order of the refusals of ``PUT /events/{id}``: 401/403, invalid id or event
not found (404), body or field invalid (400; the fields are checked against
the stored event, e.g. the immutable date), new profile not found (404) or
not ready (409), event with exams (409, change of profile), closing with
exams in progress (409), closed event reopened by someone else while it was
being edited, or event held by a transaction (409 "try again"). Nothing is
written in any of them.
"""

import logging
from typing import Any

from domain import dates
from domain import events as event_rules
from domain import exams as exam_rules
from domain import requirement_profiles as profile_rules
from domain.errors import ConflictError, NotFoundError
from domain.events import (
    MSG_EVENT_HAS_EXAMS,
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    ExamEvent,
)
from handlers.http import (
    Event,
    Response,
    api_handler,
    current_user,
    json_body,
    json_response,
    no_content,
    path_param,
    require_examiner,
)
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo

logger = logging.getLogger(__name__)


def _get_or_404(event_id: str) -> ExamEvent:
    exam_event = event_repo.get_event(event_id)
    if exam_event is None:
        raise NotFoundError(MSG_EVENT_NOT_FOUND)
    return exam_event


def _check_profile(profile_id: str) -> None:
    """Check that an event may start using the profile: it exists and is ready.

    An early answer; for a stored profile, the event's write checks it again
    in the same transaction (``repository.events``). The main profile is not
    read.

    Raises:
        NotFoundError: If the profile does not exist.
        ConflictError: If the profile is still being copied.
    """
    profile = profile_rules.resolve_profile(profile_id, profile_repo.get_profile)
    event_rules.check_profile_usable(profile)


def _ensure_no_exam_in_progress(event_id: str) -> None:
    """Refuse closing while some exam of the event is in progress (RN008a, RN016; #198).

    Counts every exam of the event still ``IN_PROGRESS``, old ones without the
    student's marker included, from a strongly consistent query: an exam
    confirmed a moment ago is counted.

    Raises:
        ConflictError: If some exam is in progress, with how many.
        ServiceUnavailableError: If the exams table kept throttling (503).
    """
    exams = exam_repo.list_by_event(event_id, consistent=True)
    event_rules.ensure_can_close(exam_rules.count_in_progress(exams))


def _close_event(updated: ExamEvent) -> None:
    """Write the edit that takes the event from open to closed, without exams in progress.

    ``exam_count`` and ``exam_removals`` are read before the exams are
    counted, and the write is conditioned on both: an attendance confirmed
    after the read adds 1 to ``exam_count`` in the same transaction as its
    exam, and a removal of an attendance (RN020) adds 1 to
    ``exam_removals`` in the transaction that deletes it, so the write is
    refused, the exams are counted again and the answer is the 409 with the
    new count. Nothing of the edit is written in a refusal.

    Raises:
        ConflictError: If some exam is in progress, or the counter changed
            with no exam in progress by the second count (409 "try again").
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If a read or the write kept throttling (503).
    """
    counters = event_repo.get_exam_counters(updated.id)
    _ensure_no_exam_in_progress(updated.id)
    if event_repo.close_event(updated, counters):
        return
    _ensure_no_exam_in_progress(updated.id)
    # A counter moved, or a transaction kept holding the event, but nothing
    # is in progress any more (e.g. the new exam was decided or removed at
    # once): the request may simply be repeated.
    raise ConflictError(MSG_EVENT_TRY_AGAIN)


def _keep_closed(updated: ExamEvent) -> None:
    """Write an edit of a closed event that keeps it closed (renaming an old event; #198).

    Accepted even with exams in progress from before #198, so they are not
    counted. The write is conditioned on the event still being closed: if
    another examiner reopened it meanwhile (and maybe confirmed an
    attendance), writing ``CLOSED`` would close an open event without the
    check of ``_close_event``. The edit is then refused with 409 "try again"
    and nothing is written; repeated, it is the closing of an open event.

    Raises:
        ConflictError: If the event was reopened meanwhile, or a transaction
            kept holding it (409 "try again").
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
    """
    if not event_repo.save_closed_event(updated):
        raise ConflictError(MSG_EVENT_TRY_AGAIN)


@api_handler
def list_events(event: Event, context: Any) -> Response:
    """List events from the most recent to the oldest."""
    require_examiner(current_user(event))
    items = event_rules.sort_events(event_repo.list_all())
    return json_response(200, [item.to_dict() for item in items])


@api_handler
def create_event(event: Event, context: Any) -> Response:
    """Create an event, with the requirement profile it chose (default: main)."""
    user = current_user(event)
    require_examiner(user)
    exam_event = event_rules.create_event(json_body(event), now_iso=dates.utc_now_iso())
    _check_profile(exam_event.profile_id)
    event_repo.create_event(exam_event)
    logger.info(
        "Event %s created by %s (profile %s)", exam_event.id, user.sub, exam_event.profile_id
    )
    return json_response(201, exam_event.to_dict())


@api_handler
def get_event(event: Event, context: Any) -> Response:
    """Return an event."""
    require_examiner(current_user(event))
    return json_response(
        200, _get_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND)).to_dict()
    )


@api_handler
def update_event(event: Event, context: Any) -> Response:
    """Edit an event's name, status and, while it has no exams, requirement profile.

    Closing an open event is refused while it has exams in progress (RN016,
    #198); that refusal comes after the profile's.
    """
    user = current_user(event)
    require_examiner(user)
    existing = _get_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    updated = event_rules.update_event(existing, json_body(event), now_iso=dates.utc_now_iso())
    if updated.profile_id != existing.profile_id:
        _check_profile(updated.profile_id)
        # Quick answer for exams already visible; the condition on
        # ``exam_count`` in the write is what guarantees it under concurrency.
        # Without exams there is none in progress either, so this write also
        # covers a closing in the same request.
        if exam_repo.event_has_exams(existing.id):
            raise ConflictError(MSG_EVENT_PROFILE_LOCKED)
        event_repo.change_event_profile(updated)
    elif event_rules.is_closing(existing, updated):
        _close_event(updated)
    elif not updated.is_open:
        # Closed before and after: only if it is still closed when written.
        _keep_closed(updated)
    else:
        event_repo.save_event(updated)
    logger.info(
        "Event %s updated by %s (status %s, profile %s)",
        updated.id,
        user.sub,
        updated.status,
        updated.profile_id,
    )
    return json_response(200, updated.to_dict())


@api_handler
def delete_event(event: Event, context: Any) -> Response:
    """Delete an event without exams (RN016)."""
    user = current_user(event)
    require_examiner(user)
    exam_event = _get_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    # Quick answer for exams already visible; the conditional delete on
    # ``exam_count`` is what guarantees it under concurrency.
    if exam_repo.event_has_exams(exam_event.id):
        raise ConflictError(MSG_EVENT_HAS_EXAMS)
    event_repo.delete_event(exam_event.id)
    logger.info("Event %s deleted by %s", exam_event.id, user.sub)
    return no_content()
