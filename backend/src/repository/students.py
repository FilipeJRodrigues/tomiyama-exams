"""Persistence of students in the ``Students`` table.

Keys: PK ``id``; GSI ``by_owner`` (PK ``owner_id``) lists a guardian's students.

Every read by key here is strongly consistent (``ConsistentRead=True``): the
student, the ``exam_in_progress_id`` marker and the re-read after a refused
write. An eventually consistent read may return, for about a second after a
write, the item from before it (or none right after it was created), which
answered a false 404 right after the ``POST``, used an old graduation as the
optimistic lock (false 403/409) or saw a marker already removed by the
decision (#78). ``get_names`` (``BatchGetItem``) and the lists stay eventual.

The lists come in two forms: the students only (``list_all``,
``list_by_owner``) and each student with its exam-in-progress marker
(``list_with_markers``, for ``GET /students``, #198).
"""

import logging
from collections.abc import Iterable
from datetime import date
from typing import Any

from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from domain.errors import ConflictError, ForbiddenError, NotFoundError
from domain.exams import InProgressMarker
from domain.students import (
    MSG_GRADUATION_IN_PROGRESS,
    MSG_GRADUATION_LOCKED,
    MSG_STUDENT_CHANGED,
    MSG_STUDENT_HAS_EXAMS,
    MSG_STUDENT_NOT_FOUND,
    Student,
)
from repository.tables import (
    EXAM_COUNT,
    EXAM_IN_PROGRESS,
    EXAM_IN_PROGRESS_EVENT,
    NO_EXAMS_CONDITION,
    STUDENTS_TABLE_ENV,
    batch_get,
    get_item_or_busy,
    paginate,
    raise_if_throttled,
    replace_fields,
    table,
    write_retrying_held,
)

logger = logging.getLogger(__name__)

BY_OWNER_INDEX = "by_owner"


def _to_item(student: Student) -> dict[str, Any]:
    item = student.to_dict()
    return {key: value for key, value in item.items() if value is not None}


def _from_item(item: dict[str, Any]) -> Student:
    return Student(
        id=item["id"],
        owner_id=item["owner_id"],
        full_name=item["full_name"],
        birth_date=date.fromisoformat(item["birth_date"]),
        current_belt_id=item["current_belt_id"],
        current_belt_since=date.fromisoformat(item["current_belt_since"]),
        stripes=int(item.get("stripes", 0)),
        federation_id=item.get("federation_id"),
        active=bool(item.get("active", True)),
        created_at=item["created_at"],
        updated_at=item["updated_at"],
    )


# Graduation attributes (RN013): left out of the write when an edit keeps them.
GRADUATION_ATTRIBUTES = ("current_belt_id", "current_belt_since", "stripes")


def _graduation_of(student: Student) -> dict[str, Any]:
    """Return the graduation attributes as stored (same serialization as ``_to_item``)."""
    item = student.to_dict()
    return {attribute: item[attribute] for attribute in GRADUATION_ATTRIBUTES}


def get_student(student_id: str) -> Student | None:
    """Return a student by id, or None.

    Strongly consistent: a student created or edited a moment ago is already
    seen, and the graduation read is the one the next conditional write and
    the decision compare against (RN005, RN009, RN013).

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    item = get_item_or_busy(table(STUDENTS_TABLE_ENV), {"id": student_id}, ConsistentRead=True)
    return _from_item(item) if item else None


def get_names(student_ids: Iterable[str]) -> dict[str, str]:
    """Return ``{id: full_name}`` for the given students (missing ids are left out).

    Reads only the two attributes with ``BatchGetItem`` (``tables.batch_get``):
    100 keys per call, unprocessed keys asked again a limited number of times
    with backoff.

    Raises:
        ServiceUnavailableError: If the table kept throttling or keys stayed
            unprocessed (503).
    """
    keys = [{"id": student_id} for student_id in sorted(set(student_ids))]
    items = batch_get(table(STUDENTS_TABLE_ENV), keys, attributes=("id", "full_name"))
    return {item["id"]: item["full_name"] for item in items}


def in_progress_marker(item: dict[str, Any]) -> InProgressMarker | None:
    """Return the exam-in-progress marker of a stored student, or None (RN005).

    Markers written before #198 have no event id (``event_id`` None).
    """
    exam_id = item.get(EXAM_IN_PROGRESS)
    if not exam_id:
        return None
    return InProgressMarker(exam_id=exam_id, event_id=item.get(EXAM_IN_PROGRESS_EVENT) or None)


def _scan_all() -> Iterable[dict[str, Any]]:
    return paginate(table(STUDENTS_TABLE_ENV).scan)


def _query_owner(owner_id: str) -> Iterable[dict[str, Any]]:
    return paginate(
        table(STUDENTS_TABLE_ENV).query,
        IndexName=BY_OWNER_INDEX,
        KeyConditionExpression=Key("owner_id").eq(owner_id),
    )


def list_all() -> list[Student]:
    """Return every student (at most a few hundred items)."""
    return [_from_item(item) for item in _scan_all()]


def list_by_owner(owner_id: str) -> list[Student]:
    """Return the students registered by a guardian."""
    return [_from_item(item) for item in _query_owner(owner_id)]


def list_with_markers(
    owner_id: str | None = None,
) -> list[tuple[Student, InProgressMarker | None]]:
    """Return the students, each with its exam-in-progress marker (None without one).

    The same reads as ``list_all`` (``owner_id`` None) and ``list_by_owner``:
    the marker is in the student's item, so it costs nothing more.
    """
    items = _scan_all() if owner_id is None else _query_owner(owner_id)
    return [(_from_item(item), in_progress_marker(item)) for item in items]


def create_student(student: Student) -> None:
    """Insert a new student.

    Raises:
        ServiceUnavailableError: If the write kept throttling (503).
    """
    try:
        table(STUDENTS_TABLE_ENV).put_item(
            Item=_to_item(student), ConditionExpression="attribute_not_exists(id)"
        )
    except ClientError as exc:
        raise_if_throttled(exc, "PutItem on Students")
        raise


def has_exam_in_progress(student_id: str) -> bool:
    """Return whether the student carries the ``exam_in_progress_id`` marker (RN005).

    Strongly consistent, so a marker removed by a decision a moment ago no
    longer blocks a graduation edit.

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    item = get_item_or_busy(
        table(STUDENTS_TABLE_ENV),
        {"id": student_id},
        ProjectionExpression=EXAM_IN_PROGRESS,
        ConsistentRead=True,
    )
    return bool(item and item.get(EXAM_IN_PROGRESS))


def save_student(
    student: Student,
    *,
    require_no_exams: bool = False,
    require_no_exam_in_progress: bool = False,
    write_graduation: bool = True,
    expected_graduation: Student | None = None,
) -> Student:
    """Rewrite an existing student's attributes, keeping ``exam_count`` and the marker.

    A transaction holding the student item (an attendance, a decision, a
    removal of an attendance) makes the write be retried, with the same
    condition (``write_retrying_held``, #200); a condition that fails on a
    new attempt is told apart by the same re-read as on the first one.

    Args:
        student: Student with the new values.
        require_no_exams: Write only while the student has no exam. Used when a
            guardian changes the graduation (RN013), so an attendance confirmed
            after the handler's check still blocks the change.
        require_no_exam_in_progress: Write only while the student has no exam
            in progress (no ``exam_in_progress_id``). Used whenever the
            graduation changes (RN005), for the same race.
        write_graduation: Also write the belt, the belt date and the stripes.
            False when the edit keeps them: the stored graduation then stays
            as it is, so an approval written after the caller's read is never
            reverted by an edit of the other fields (RN009).
        expected_graduation: Student as the caller read it. With
            ``write_graduation``, write only while the stored belt, belt date
            and stripes are still the ones read (optimistic lock), so an
            approval written after the read is never reverted by an edit that
            changes the graduation (RN009).

    Returns:
        The student as stored after the write.

    Raises:
        NotFoundError: If the student was deleted meanwhile.
        ForbiddenError: If ``require_no_exams`` and the student has an exam
            (wins over the exam in progress, as in ``domain.students``).
        ConflictError: If ``require_no_exam_in_progress`` and the student has
            an exam in progress, or if the stored graduation is no longer
            ``expected_graduation``'s, or a transaction kept holding the
            student item after every attempt (``ChangeInProgressError``,
            "Outra alteração está em andamento. Tente de novo."; nothing written).
        ServiceUnavailableError: If the write, or the re-read after a failed
            condition, kept throttling (503).
    """
    fields = student.to_dict()
    if not write_graduation:
        for attribute in GRADUATION_ATTRIBUTES:
            del fields[attribute]
    arguments = replace_fields(fields)
    condition = "attribute_exists(id)"
    if require_no_exams:
        condition += f" AND ({NO_EXAMS_CONDITION})"
        arguments["ExpressionAttributeValues"][":zero"] = 0
    if require_no_exam_in_progress:
        condition += f" AND attribute_not_exists({EXAM_IN_PROGRESS})"
    expected = (
        _graduation_of(expected_graduation)
        if write_graduation and expected_graduation is not None
        else None
    )
    if expected is not None:
        for index, (attribute, value) in enumerate(expected.items()):
            arguments["ExpressionAttributeNames"][f"#g{index}"] = attribute
            arguments["ExpressionAttributeValues"][f":g{index}"] = value
            condition += f" AND #g{index} = :g{index}"
    students_table = table(STUDENTS_TABLE_ENV)
    try:
        response = write_retrying_held(
            lambda: students_table.update_item(
                **arguments, ConditionExpression=condition, ReturnValues="ALL_NEW"
            ),
            f"Student edit on student {student.id}",
            log=logger,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        # Strongly consistent: the error must reflect the write that made the condition fail.
        item = get_item_or_busy(students_table, {"id": student.id}, ConsistentRead=True)
        if item is None:
            raise NotFoundError(MSG_STUDENT_NOT_FOUND) from exc
        if require_no_exams and int(item.get(EXAM_COUNT, 0)) > 0:
            raise ForbiddenError(MSG_GRADUATION_LOCKED) from exc
        if require_no_exam_in_progress and item.get(EXAM_IN_PROGRESS):
            raise ConflictError(MSG_GRADUATION_IN_PROGRESS) from exc
        if expected is not None and any(
            item.get(attribute) != value for attribute, value in expected.items()
        ):
            raise ConflictError(MSG_STUDENT_CHANGED) from exc
        # The blocking state is gone by the re-read (e.g. the exam was decided
        # in between); report the lock the write actually checked.
        if require_no_exams:
            raise ForbiddenError(MSG_GRADUATION_LOCKED) from exc
        raise ConflictError(MSG_GRADUATION_IN_PROGRESS) from exc
    return _from_item(response["Attributes"])


def delete_student(student_id: str) -> None:
    """Delete a student only if it has no exam (RN018).

    The condition reads the ``exam_count`` kept by the attendance transaction,
    so an attendance confirmed after any earlier check still blocks the delete.
    The delete is retried, with the same condition, while a transaction holds
    the student item (``write_retrying_held``, #200).

    Raises:
        ConflictError: If the student has exams ("Aluno possui exames
            registrados"), or a transaction kept holding the student item
            after every attempt (``ChangeInProgressError``, "Outra alteração
            está em andamento. Tente de novo."); nothing is deleted.
        ServiceUnavailableError: If the delete kept throttling (503).
    """
    try:
        write_retrying_held(
            lambda: table(STUDENTS_TABLE_ENV).delete_item(
                Key={"id": student_id},
                ConditionExpression=NO_EXAMS_CONDITION,
                ExpressionAttributeValues={":zero": 0},
            ),
            f"Student delete on student {student_id}",
            log=logger,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        raise ConflictError(MSG_STUDENT_HAS_EXAMS) from exc
