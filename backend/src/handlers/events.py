"""Exam event routes, examiners only (RN016).

- ``GET /events``: list, most recent first (§ 6.5).
- ``POST /events``: create (``status`` defaults to ``OPEN``, ``profile_id`` to
  the main requirement profile).
- ``GET /events/{id}``: read one event.
- ``PUT /events/{id}``: edit ``name`` and ``status`` (reopening is allowed;
  closing an open event only without exams in progress, #198);
  ``exam_date`` is immutable; ``profile_id`` changes only while the event has
  no exams. An edit that keeps the status read (open or closed, with or
  without a change of profile) is written only while the event still has
  that status (#198, #212). Every field is optional: without ``name``, the
  stored name is kept and not written, so closing or reopening from the list
  keeps a rename by another examiner (decision of 2026-12-11, #221).
- ``DELETE /events/{id}``: remove an event without exams.
- ``POST /events/{id}/close``: close an open event removing, in the same
  transaction, the attendances of its exams in progress, listed exactly in
  the body (RN016, RN020; decision of 2026-12-02, #211).

The event chooses the requirement profile of its exam sheets (#144, decision
of 2026-11-12): the profile must exist (404) and be ``READY`` (409). Every
answer that brings an event has the read-only ``has_exams`` (#144, step
4d-1): whether the change of profile would be refused, as of the read (see
``update_event`` and ``close_with_removals`` for their answers). It only
informs; the write still checks the lock.

Order of the refusals of ``PUT /events/{id}``: 401/403, invalid id or event
not found (404), body or field invalid (400; the fields are checked against
the stored event, e.g. the immutable date), new profile not found (404) or
not ready (409), event with exams (409, change of profile), closing with
exams in progress (409), event whose status changed while it was being
edited by an edit that keeps the status read (an open event closed, or a
closed event reopened, by someone else; #198, #212), or event held by a
transaction (409 "try again"). Nothing is written in any of them.
"""

import logging
from dataclasses import replace
from typing import Any

from domain import dates
from domain import event_closing as closing_rules
from domain import events as event_rules
from domain import exams as exam_rules
from domain import requirement_profiles as profile_rules
from domain.errors import ConflictError, NotFoundError
from domain.event_closing import AttendanceToRemove
from domain.events import (
    MSG_EVENT_HAS_EXAMS,
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    ExamEvent,
)
from domain.exams import Exam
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
from repository import answers as answer_repo
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo
from repository.events import ExamCounters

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


def _name_option(keep_name: bool) -> dict[str, bool]:
    """The ``keep_name`` option of the event's write, given only when True (RN016, #221).

    Without ``name`` in the body, the write leaves the stored name as it is,
    even one renamed by another examiner after this request read the event.
    With the name, the repository is called exactly as before #221 (the
    tests that wrap these writes rely on that call).
    """
    return {"keep_name": True} if keep_name else {}


def _close_event(updated: ExamEvent, keep_name: bool) -> bool:
    """Write the edit that takes the event from open to closed, without exams in progress.

    ``exam_count`` and ``exam_removals`` are read before the exams are
    counted, and the write is conditioned on both: an attendance confirmed
    after the read adds 1 to ``exam_count`` in the same transaction as its
    exam, and a removal of an attendance (RN020) adds 1 to
    ``exam_removals`` in the transaction that deletes it, so the write is
    refused, the exams are counted again and the answer is the 409 with the
    new count. Nothing of the edit is written in a refusal.

    Returns:
        ``has_exams`` at the instant of the write (#144, step 4d-1): from the
        ``exam_count`` the write was conditioned on, later than the read at
        the start of the request.

    Raises:
        ConflictError: If some exam is in progress, or the counter changed
            with no exam in progress by the second count (409 "try again").
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If a read or the write kept throttling (503).
    """
    counters = event_repo.get_exam_counters(updated.id)
    _ensure_no_exam_in_progress(updated.id)
    if event_repo.close_event(updated, counters, **_name_option(keep_name)):
        return counters.has_exams
    _ensure_no_exam_in_progress(updated.id)
    # A counter moved, or a transaction kept holding the event, but nothing
    # is in progress any more (e.g. the new exam was decided or removed at
    # once): the request may simply be repeated.
    raise ConflictError(MSG_EVENT_TRY_AGAIN)


def _keep_closed(updated: ExamEvent, keep_name: bool) -> None:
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
    if not event_repo.save_closed_event(updated, **_name_option(keep_name)):
        raise ConflictError(MSG_EVENT_TRY_AGAIN)


def _keep_open(updated: ExamEvent, keep_name: bool) -> None:
    """Write an edit of an open event that keeps it open (renaming; RN016, #212).

    The write is conditioned on the event still being open: if another
    examiner closed it meanwhile (by ``PUT`` or by ``POST /events/{id}/close``,
    which may also have removed its attendances), writing ``OPEN`` would
    reopen it without anyone asking. The edit is then refused with 409 "try
    again" and nothing is written; the event stays closed as the other
    examiner left it. Closed and reopened meanwhile, the event is open at
    the write and the edit is written.

    Raises:
        ConflictError: If the event was closed meanwhile, or a transaction
            kept holding it (409 "try again").
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
    """
    if not event_repo.save_open_event(updated, **_name_option(keep_name)):
        raise ConflictError(MSG_EVENT_TRY_AGAIN)


def _change_profile(existing: ExamEvent, updated: ExamEvent, keep_name: bool) -> None:
    """Write an edit that changes the event's profile (the caller checked the new one).

    Keeping the status read, the write is conditioned on the event still
    having it (``change_event_profile``; #212): closed meanwhile, an open
    event is not reopened, and reopened meanwhile, a closed one is not closed
    again (409 "try again", nothing written). Reopening or closing in the
    same request is written whatever the stored status is
    (``change_event_profile_and_status``): reopening is asked on purpose, and
    an event without exams has none in progress.

    Raises:
        ConflictError: If the event has exams (409, the profile is locked),
            the new profile is not ready, or the status changed meanwhile
            (409 "try again").
        NotFoundError: If the event was deleted meanwhile, or the new profile
            does not exist (any more).
        ServiceUnavailableError: If the write or a re-read kept throttling (503).
    """
    if updated.status == existing.status:
        event_repo.change_event_profile(updated, **_name_option(keep_name))
    else:
        event_repo.change_event_profile_and_status(updated, **_name_option(keep_name))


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
    #198); that refusal comes after the profile's. An edit that keeps the
    status read is refused with 409 "try again" if another examiner changed
    it meanwhile (#212); reopening is written whatever the stored status is.

    ``name`` is optional (#221): without it, the stored name is kept and
    none of the writes writes it. The answer is the event as the request
    built it, so its ``name`` is the one read at the start of the request,
    which a rename written in between makes old (as in #162).

    ``has_exams`` of the answer (#144, step 4d-1), without an extra read: the
    one read at the start of the request, like the rest of the answer, but
    where the write itself pins it: False after a change of profile (written
    only while ``exam_count`` is zero or absent) and, when closing, the one of
    the ``exam_count`` read just before the write and held by its condition.
    """
    user = current_user(event)
    require_examiner(user)
    existing = _get_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    payload = json_body(event)
    updated = event_rules.update_event(existing, payload, now_iso=dates.utc_now_iso())
    keep_name = not event_rules.edits_name(payload)
    has_exams = existing.has_exams
    if updated.profile_id != existing.profile_id:
        _check_profile(updated.profile_id)
        # Quick answer for exams already visible; the condition on
        # ``exam_count`` in the write is what guarantees it under concurrency.
        # Without exams there is none in progress either, so this write also
        # covers a closing in the same request.
        if exam_repo.event_has_exams(existing.id):
            raise ConflictError(MSG_EVENT_PROFILE_LOCKED)
        _change_profile(existing, updated, keep_name)
        # Written only without exams (``NO_EXAMS_CONDITION``): none at the write.
        has_exams = False
    elif event_rules.is_closing(existing, updated):
        has_exams = _close_event(updated, keep_name)
    elif not updated.is_open:
        # Closed before and after: only if it is still closed when written.
        _keep_closed(updated, keep_name)
    elif existing.is_open:
        # Open before and after: only if it is still open when written (#212).
        _keep_open(updated, keep_name)
    else:
        # Reopening, asked on purpose: whatever the status is when written.
        event_repo.save_event(updated, **_name_option(keep_name))
    logger.info(
        "Event %s updated by %s (status %s, profile %s)",
        updated.id,
        user.sub,
        updated.status,
        updated.profile_id,
    )
    return json_response(200, replace(updated, has_exams=has_exams).to_dict())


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


def _event_and_counters(event_id: str) -> tuple[ExamEvent, ExamCounters]:
    """Read the event and its counters together (one strongly consistent ``GetItem``).

    Raises:
        NotFoundError: If the event does not exist.
        ServiceUnavailableError: If the table kept throttling (503).
    """
    found = event_repo.get_event_with_counters(event_id)
    if found is None:
        raise NotFoundError(MSG_EVENT_NOT_FOUND)
    return found


def _exams_to_remove(event_id: str, requested: list[AttendanceToRemove]) -> list[Exam]:
    """Read the event's exams (strongly consistent) and compare them with the request.

    Raises:
        ConflictError: If the exams in progress are not exactly the requested ones.
        ServiceUnavailableError: If the exams table kept throttling (503).
    """
    exams = exam_repo.list_by_event(event_id, consistent=True)
    return closing_rules.exams_to_remove(exams, requested)


def _check_once_more(event_id: str, requested: list[AttendanceToRemove]) -> None:
    """Tell why the closing was refused after the event's counters changed (only once).

    The event and the exams are read again, as at the start of the request:
    the event deleted is the 404, closed meanwhile the 409 "já encerrado",
    and a list of exams in progress that no longer matches the request the
    409 "lista mudou". If it still matches (e.g. an attendance and its
    removal both landed in between), nothing is written again: the answer is
    409 "Outra alteração está em andamento. Tente de novo.", and repeating
    the request closes the event.

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ConflictError: Always.
        ServiceUnavailableError: If a read kept throttling (503).
    """
    exam_event, _ = _event_and_counters(event_id)
    closing_rules.ensure_open_to_close(exam_event)
    _exams_to_remove(event_id, requested)
    raise ConflictError(MSG_EVENT_TRY_AGAIN)


@api_handler
def close_with_removals(event: Event, context: Any) -> Response:
    """Close an open event removing the attendances still in progress (RN016, RN020; #211).

    Only on this explicit request (decision of 2026-12-02): the common
    closing (``PUT /events/{id}``) still refuses an event with exams in
    progress (#198). The body lists exactly the students whose exam is in
    progress, each with that exam's id (``domain.event_closing``); every
    attendance listed is removed as in RN020 (the exam and its marks deleted,
    the student free again, the counters adjusted) and the event is closed,
    in one transaction, all or nothing (``exam_repo.close_event_removing``).
    Decided exams are not touched. The marks of the removed exams are then
    deleted in the background, in one run (``answer_repo.start_cleanup_many``):
    if it cannot be started, the answer is still 200 and the next cleanup run
    finishes it.

    Checks, in order: login (401), examiner (403), event id and event (404),
    body (413, 400), event already closed (409), the list of exams in
    progress (409), then the write (404, 409 or 503 under concurrency). The
    event and its counters are read before the exams, as in the closing of
    #198. Nothing is written and no cleanup is started in any refusal.

    Returns:
        200 with ``{"event": <the event, closed>, "removed_count": N}``.
    """
    user = current_user(event)
    require_examiner(user)
    event_id = path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND)
    exam_event, counters = _event_and_counters(event_id)
    requested = closing_rules.parse_removals(json_body(event))
    closing_rules.ensure_open_to_close(exam_event)
    exams = _exams_to_remove(event_id, requested)
    now_iso = dates.utc_now_iso()
    written = exam_repo.close_event_removing(
        exam_event, counters, exams, removed_by=user.sub, removed_at=now_iso
    )
    if not written:
        _check_once_more(event_id, requested)
    exam_ids = [exam.id for exam in exams]
    logger.info(
        "Event %s closed by %s removing %d attendances (exams %s deleted)",
        event_id,
        user.sub,
        len(exams),
        ", ".join(exam_ids) or "none",
    )
    answer_repo.start_cleanup_many(exam_ids)
    # The transaction held the counters as read and wrote them minus the
    # removals: ``has_exams`` as it left them (the decided exams), not as read.
    closed = closing_rules.closed_event(
        exam_event, now_iso, has_exams=counters.after_closing(len(exams)).has_exams
    )
    return json_response(200, {"event": closed.to_dict(), "removed_count": len(exams)})
