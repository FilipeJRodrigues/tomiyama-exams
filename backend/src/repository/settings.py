"""Persistence of the academy settings: one item (``id = "academy"``) in ``Settings``.

The same table keeps markers such as the initial-data load
(``repository.requirements.SEED_MARKER_ID``) under other ids.

Saving uses ``UpdateItem`` only on the model's text fields, so attributes kept
by other writers (the image metadata, RN012) are never lost.

Only the admin master changes the sensei: for anyone else the write carries a
condition that the stored ``sensei_user_id`` equals the one sent, so a change
made between any earlier read and this write is still caught.

The record is checked (``ConditionCheck`` of the sensei) by the transactions
of the decision (RN008, ``repository.exams``) and of the certificate
signatures (``repository.signatures``). While one of them holds it, a write
here gets ``TransactionConflictException``: every write of this module (the
text fields and the image metadata) is then tried again, with the same
condition, a few times (``write_retrying_held``, #200), and answers 409
"Outra alteração está em andamento. Tente de novo." if the record stays
held, with nothing written.
"""

import logging
from typing import Any

from botocore.exceptions import ClientError

from domain.errors import ForbiddenError
from domain.images import ImageMeta
from domain.settings import MSG_ONLY_MASTER_CHOOSES_SENSEI, SETTINGS_ID, AcademySettings
from repository.tables import (
    SETTINGS_TABLE_ENV,
    get_item_or_busy,
    raise_if_throttled,
    replace_fields,
    table,
    write_retrying_held,
)

logger = logging.getLogger(__name__)

_CREATED_AT = "created_at"
_SENSEI = "sensei_user_id"
# What the writes of the settings record are called in the log.
_HELD_SOURCE = f"UpdateItem on Settings ({SETTINGS_ID})"


def _from_item(item: dict[str, Any]) -> AcademySettings:
    return AcademySettings(
        academy_name=item.get("academy_name"),
        sensei_user_id=item.get("sensei_user_id"),
        certificate_city=item.get("certificate_city"),
        created_at=item.get(_CREATED_AT),
        updated_at=item.get("updated_at"),
    )


def _raise_busy(exc: ClientError) -> None:
    """Turn throttling that outlasted botocore's retries into a 503; ignore other errors."""
    raise_if_throttled(exc, "Settings table")


def get_settings() -> AcademySettings | None:
    """Return the settings, or None before the first save.

    Strongly consistent: the decision reads the sensei here (RN008), so a
    sensei chosen a moment ago may already decide, and ``GET /settings`` right
    after the ``PUT`` shows the saved fields.

    Raises:
        ServiceUnavailableError: If the table kept throttling.
    """
    try:
        item = (
            table(SETTINGS_TABLE_ENV)
            .get_item(Key={"id": SETTINGS_ID}, ConsistentRead=True)
            .get("Item")
        )
    except ClientError as exc:
        _raise_busy(exc)
        raise
    return _from_item(item) if item else None


def get_sensei_user_id() -> str | None:
    """Return only the stored ``sensei_user_id`` (None without settings or sensei).

    Strongly consistent, so a sensei replaced a moment ago is already seen;
    the projection keeps the other fields (and the logo metadata) out.

    Raises:
        ServiceUnavailableError: If the table kept throttling.
    """
    item = get_item_or_busy(
        table(SETTINGS_TABLE_ENV),
        {"id": SETTINGS_ID},
        ProjectionExpression="#sensei",
        ExpressionAttributeNames={"#sensei": _SENSEI},
        ConsistentRead=True,
    )
    value = (item or {}).get(_SENSEI)
    return value if isinstance(value, str) and value else None


def save_settings(settings: AcademySettings, *, keep_sensei: bool = False) -> AcademySettings:
    """Replace the text fields, creating the record on the first save.

    Fields set to None are removed. ``created_at`` is written only once
    (``if_not_exists``); unknown attributes of the item are kept.

    Args:
        settings: New text fields.
        keep_sensei: True for callers who may not change the sensei (anyone
            but the master): the write only happens if the stored
            ``sensei_user_id`` equals ``settings.sensei_user_id`` (both absent
            counts as equal), checked atomically by DynamoDB.

    Returns:
        The stored settings.

    Raises:
        ForbiddenError: If ``keep_sensei`` and the stored sensei differs (also
            when the condition fails on a new attempt, after a transaction
            held the record).
        ChangeInProgressError: If a transaction kept holding the record after
            every attempt (409); nothing is written.
        ServiceUnavailableError: If the table kept throttling.
    """
    fields = {key: value for key, value in settings.to_dict().items() if key != _CREATED_AT}
    update = replace_fields({"id": SETTINGS_ID, **fields})
    update["UpdateExpression"] = update["UpdateExpression"].replace(
        "SET ", "SET #created = if_not_exists(#created, :created), ", 1
    )
    update["ExpressionAttributeNames"]["#created"] = _CREATED_AT
    update["ExpressionAttributeValues"][":created"] = settings.updated_at
    if keep_sensei:
        update["ExpressionAttributeNames"]["#sensei"] = _SENSEI
        if settings.sensei_user_id is None:
            update["ConditionExpression"] = "attribute_not_exists(#sensei)"
        else:
            update["ConditionExpression"] = "#sensei = :same_sensei"
            update["ExpressionAttributeValues"][":same_sensei"] = settings.sensei_user_id
    try:
        response = write_retrying_held(
            lambda: table(SETTINGS_TABLE_ENV).update_item(**update, ReturnValues="ALL_NEW"),
            _HELD_SOURCE,
            log=logger,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            # The condition only covers the sensei, so it is the difference.
            raise ForbiddenError(MSG_ONLY_MASTER_CHOOSES_SENSEI) from exc
        raise
    return _from_item(response["Attributes"])


# --- image metadata (RN012) -------------------------------------------------------
# The images themselves live in S3 (repository.images); the settings record keeps
# only a map per image (content type, size, when and by whom), so the screen
# knows whether there is one. Each call touches a single attribute of the record
# with ``UpdateItem``/projected ``GetItem``, keeping the other fields intact.


def get_image_meta(attribute: str) -> ImageMeta | None:
    """Return the metadata kept in ``attribute`` of the settings record, or None.

    Raises:
        ServiceUnavailableError: If the table kept throttling.
    """
    item = get_item_or_busy(
        table(SETTINGS_TABLE_ENV),
        {"id": SETTINGS_ID},
        ProjectionExpression="#image",
        ExpressionAttributeNames={"#image": attribute},
    )
    return ImageMeta.from_dict((item or {}).get(attribute))


def set_image_meta(attribute: str, meta: ImageMeta) -> None:
    """Write the metadata into ``attribute``, creating the record if needed.

    Retried while a transaction holds the record (see the module docstring).

    Raises:
        ChangeInProgressError: If a transaction kept holding the record after
            every attempt (409); the metadata is not written.
        ServiceUnavailableError: If the table kept throttling.
    """
    write_retrying_held(
        lambda: table(SETTINGS_TABLE_ENV).update_item(
            Key={"id": SETTINGS_ID},
            UpdateExpression="SET #image = :meta",
            ExpressionAttributeNames={"#image": attribute},
            ExpressionAttributeValues={":meta": meta.to_dict()},
        ),
        _HELD_SOURCE,
        log=logger,
    )


def remove_image_meta(attribute: str) -> None:
    """Remove ``attribute`` from the settings record (no-op if absent).

    The condition keeps a removal from creating an empty settings record.
    Retried while a transaction holds the record (see the module docstring).

    Raises:
        ChangeInProgressError: If a transaction kept holding the record after
            every attempt (409); the metadata is kept.
        ServiceUnavailableError: If the table kept throttling.
    """
    try:
        write_retrying_held(
            lambda: table(SETTINGS_TABLE_ENV).update_item(
                Key={"id": SETTINGS_ID},
                UpdateExpression="REMOVE #image",
                ConditionExpression="attribute_exists(id)",
                ExpressionAttributeNames={"#image": attribute},
            ),
            _HELD_SOURCE,
            log=logger,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return
        raise
