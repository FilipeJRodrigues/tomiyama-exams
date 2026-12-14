/**
 * MSW handlers that follow the contract in `backend/README.md`. They check the
 * simulated token like the JWT authorizer, filter students by owner like the API and
 * answer the student form with the backend messages (`domain/students.py`,
 * `domain/validation.py`): RN013, RN014 and RN018, and the student's exam history
 * (`list_student_exams`, `domain/history.py`: RN018) and the exam notices to the guardian
 * (`list_exam_notices`, `domain/notices.py`: RN019). The exam day (§ 6.3) gets the event
 * list and the attendance confirmation (`handlers/events.py`, `handlers/exams.py`,
 * `domain/exams.py`): RN005 and RN016, and the removal of an attendance confirmed by mistake
 * (`remove_attendance`: RN020); closing an event may remove the attendances still in progress
 * (`close_with_removals`, `domain/event_closing.py`: RN016, RN020, #211), with the marks of each
 * exam in progress (`include=marked_count`). The exam screen (§ 6.4) gets the exam sheet with the
 * RN007 summary (`get_exam_sheet`, `domain/scoring.py`), the marking of its items
 * (`mark_answer`, `unmark_answer`, `domain/answers.py`: RN006, RN010, RN016) and the
 * examiners (`handlers/users.py`), the settings (`handlers/settings.py`) and the
 * sensei decision (`decide_exam`: RN008, RN008a, RN009, RN010). The belts screen (§ 6.5) gets
 * the belt edit (`update_belt`, `apply_belt_update` in `domain/belts.py`: RN015; only the
 * admin master changes name, kyū, order, level and colors, #142), the
 * requirements CRUD (`handlers/requirements.py`, `build_requirement` in
 * `domain/requirements.py`: RN017) by profile, with the profiles listed, read, created, renamed,
 * deleted and their stalled copy or deletion resumed (`handlers/requirement_profiles.py`,
 * `domain/requirement_profiles.py`, #144; a copy or a deletion going on advances on each read of
 * its profile)
 * and the events CRUD (`handlers/events.py`, `domain/events.py`: RN016), with the requirement
 * profile of each event (#144: ready to be chosen, fixed once the event has exams) and the
 * read-only `has_exams` in every answer with an event (step 4d-1; the exam sheet and its marking
 * use the event's profile). The academy screen (§ 6.6) gets the logos
 * (`handlers/logos.py`, `parse_image_upload` in `domain/images.py`: RN012), with a data URL
 * in place of the pre-signed S3 URL.
 */
import { http, HttpResponse, type HttpHandler } from 'msw';

import { buildApiUrl } from '../api/client';
import type {
  AcademySettings,
  Belt,
  BeltLevel,
  Eligibility,
  EventStatus,
  Exam,
  ExamEvent,
  ExamInProgress,
  ExamNotice,
  ExamSheet,
  ExamSheetItem,
  ExamSummary,
  ExamView,
  ImageContentType,
  KindSummary,
  LogoMeta,
  LogoSlot,
  LogoView,
  Requirement,
  RequirementKind,
  RequirementProfile,
  Student,
  StudentHistoryEntry,
  StudentView,
} from '../api/types';
import { MAIN_PROFILE, MAIN_PROFILE_ID } from '../api/types';
import { decodeMockToken, type MockClaims } from '../auth/mockToken';
import { EXAMINER_GROUP, isMasterFromGroups } from '../auth/types';
import { ageInYears, formatDate, parseIsoDate, todayIso } from '../lib/dates';
import { compareByName, foldName, foldText } from '../lib/text';
import {
  MOCK_COPY_STEP,
  MOCK_DELETE_STEP,
  createMockDb,
  mockCopiedRequirementId,
  mockCopyOf,
  type MockDb,
  type MockEvent,
  type MockLogo,
  type MockStudent,
} from './data';

function claimsFrom(request: Request): MockClaims | null {
  const header = request.headers.get('Authorization') ?? '';
  const token = header.replace(/^Bearer\s+/i, '');
  return token ? decodeMockToken(token) : null;
}

/** API Gateway answers 401 in English before the Lambda runs. */
function unauthorized() {
  return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
}

function badRequest(message: string) {
  return HttpResponse.json({ message }, { status: 400 });
}

function errorResponse(status: number, message: string) {
  return HttpResponse.json({ message }, { status });
}

const MSG_STUDENT_NOT_FOUND = 'Aluno não encontrado';
const MSG_GRADUATION_LOCKED = 'Somente examinadores alteram a graduação após o primeiro exame';
const MSG_STUDENT_HAS_EXAMS = 'Aluno possui exames registrados';
const MSG_INVALID_DATES = 'Datas inválidas: verifique nascimento e data da faixa atual';
const MSG_INVALID_BODY = 'Corpo da requisição inválido: envie um objeto JSON';
const MAX_STRIPES = 4;
const MSG_EXAMINERS_ONLY = 'Esta área é dos examinadores';
const MSG_GUARDIANS_ONLY = 'Esta área é dos responsáveis';
const MSG_EVENT_NOT_FOUND = 'Evento não encontrado';
const MSG_ALREADY_CONFIRMED = 'Presença já confirmada neste evento';
const MSG_EVENT_CLOSED = 'Evento encerrado';
const MSG_EVENT_HAS_EXAMS = 'Evento possui exames registrados';
const MSG_EVENT_DATE_LOCKED = 'A data do evento não pode ser alterada';
/** RN005 refusal when the event of the exam that holds the student is not found (#198). */
const MSG_HELD_IN_UNKNOWN_EVENT = 'O aluno já tem um exame em andamento em outro evento.';
const EVENT_MAX_NAME = 80;
const EVENT_STATUSES: readonly EventStatus[] = ['OPEN', 'CLOSED'];
const MSG_STUDENT_INACTIVE = 'Aluno inativo não pode fazer exame';
const MSG_EXAM_NOT_FOUND = 'Exame não encontrado';
const MSG_REQUIREMENT_NOT_FOUND = 'Requisito não encontrado';
const MSG_INVALID_CORRECT = 'Marcação inválida: envie correct como true (certo) ou false (errado)';
const MSG_EXAM_DECIDED = 'Exame já decidido';
const MSG_ITEM_NOT_IN_BELT = 'Item não pertence à faixa do exame';
const MSG_NO_SENSEI = 'Defina o sensei nas configurações da academia';
const MSG_SENSEI_ONLY = 'Somente o sensei pode decidir o exame';
const MSG_SENSEI_NOT_ACTIVE_EXAMINER = 'O sensei precisa ser um examinador ativo';
const MSG_ONLY_MASTER_CHOOSES_SENSEI = 'Somente o administrador master escolhe o sensei';
const SETTINGS_MAX_ACADEMY_NAME = 255;
const SETTINGS_MAX_CERTIFICATE_CITY = 80;
const SETTINGS_MAX_SENSEI_USER_ID = 128;
const MSG_LOGO_NOT_FOUND = 'Logo não encontrado';
const MSG_INVALID_IMAGE = 'Envie PNG ou JPEG de até 2 MB';
const MSG_BODY_TOO_LARGE = 'Corpo da requisição grande demais';
/** Body limit of every route with a body (3 MiB in UTF-8, README "Erros comuns"). */
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** Longest base64 text that can decode to `MAX_IMAGE_BYTES`. */
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const PRESIGNED_URL_SECONDS = 300;
const LOGO_SLOTS: readonly LogoSlot[] = ['primary', 'secondary'];
/** Standard base64 with padding, no line breaks (`b64decode(validate=True)`). */
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const IMAGE_SIGNATURES: readonly (readonly [ImageContentType, readonly number[]])[] = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
];
const MSG_INVALID_RESULT =
  'Resultado inválido: envie result como APPROVED (aprovado) ou FAILED (reprovado)';
const MSG_GRADUATION_CHANGED =
  'A graduação do aluno mudou desde a presença. Confira antes de decidir.';
const NOTES_MAX = 500;
const MSG_BELT_NOT_FOUND = 'Faixa não encontrada';
const MSG_BELT_NAME_TAKEN = 'Já existe uma faixa com este nome';
const MSG_BELT_ORDER_TAKEN = 'Já existe uma faixa com esta ordem';
const MSG_ONLY_MASTER_EDITS_BELT =
  'Somente o administrador master altera nome, kyū, ordem, nível e cores da faixa';
const BELT_LEVELS: readonly BeltLevel[] = ['BASIC', 'INTERMEDIATE'];
const REQUIREMENT_KINDS: readonly RequirementKind[] = ['THEORY', 'PRACTICE'];
const REQUIREMENT_MAX_CATEGORY = 60;
const REQUIREMENT_MAX_TEXT = 2000;
const REQUIREMENT_MAX_SORT_ORDER = 9999;
const MSG_REQUIREMENT_HAS_ANSWERS = 'Requisito possui respostas registradas';
const MSG_REQUIREMENT_LOCKED =
  'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';
const MSG_DEFAULT_SORT_ORDER_FULL =
  'Ordem: a faixa já tem um item na ordem 9999; informe a ordem do novo item';
const MSG_KIND_FILTER = 'Filtro tipo: use THEORY ou PRACTICE';
const MSG_ITEM_NOT_IN_PROFILE = 'Item não pertence ao perfil de requisitos do exame';
const MSG_PROFILE_NOT_FOUND = 'Perfil de requisitos não encontrado';
const MSG_PROFILE_FIELD = 'Perfil: valor inválido';
const MSG_PROFILE_LOCKED = 'Perfil: o perfil de um requisito não pode ser alterado';
const MSG_MAIN_PROFILE_MASTER_ONLY =
  'Somente o administrador master altera o perfil principal de requisitos';
const MSG_PROFILE_COPYING =
  'O perfil ainda está sendo copiado. Aguarde o fim da cópia para alterar os itens.';
const MSG_PROFILE_ITEMS_DELETING =
  'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';
/** `MAX_PROFILE_ID` of `domain/requirement_profiles.py`. */
const MAX_PROFILE_ID = 64;
/** `MAX_PROFILE_NAME` and `MAX_PROFILES` (the main one included) of the same module. */
const MAX_PROFILE_NAME = 60;
const MAX_PROFILES = 3;
const MSG_SOURCE_PROFILE_NOT_FOUND = 'Perfil de origem não encontrado';
const MSG_SOURCE_PROFILE_DELETING = 'O perfil de origem está sendo excluído. Escolha outro perfil.';
const MSG_SOURCE_PROFILE_COPYING =
  'O perfil de origem ainda está sendo copiado. Aguarde o fim da cópia.';
const MSG_PROFILE_LIMIT = `Limite de ${String(MAX_PROFILES)} perfis de requisitos atingido. Exclua um perfil para criar outro.`;
const MSG_PROFILE_NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const MSG_MAIN_PROFILE_RENAME = 'O nome do perfil principal não pode ser alterado';
const MSG_PROFILE_DELETING = 'O perfil está sendo excluído';
const MSG_PROFILE_READY = 'A cópia deste perfil já terminou';
const MSG_COPY_IN_PROGRESS = 'A cópia deste perfil está em andamento. Aguarde.';
const MSG_MAIN_PROFILE_DELETE = 'O perfil principal não pode ser excluído';
const MSG_PROFILE_IN_USE = 'O perfil é usado por um evento e não pode ser excluído';
const MSG_DELETE_COPY_IN_PROGRESS =
  'A cópia deste perfil está em andamento. Aguarde o fim da cópia para excluí-lo.';
const MSG_EVENT_PROFILE_COPYING =
  'O perfil ainda está sendo copiado. Aguarde o fim da cópia para usá-lo em um evento.';
const MSG_EVENT_PROFILE_DELETING =
  'O perfil está sendo excluído e não pode ser usado em um evento.';
const MSG_EVENT_PROFILE_LOCKED =
  'O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames';
const MSG_PROFILE_IS_COPY_SOURCE =
  'O perfil está sendo copiado para outro perfil. Aguarde o fim da cópia, ou exclua o perfil em cópia, para excluí-lo.';
/** `MAX_PATH_ID_BYTES` of `handlers/http.py`: a longer path id is a 404 before any read. */
const MAX_PATH_ID_BYTES = 1024;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
/** `include` of `GET /events/{id}/exams` (#211): only `marked_count`. */
const INCLUDE_MARKED_COUNT = 'marked_count';
const MSG_INCLUDE = 'Parâmetro include: use marked_count';
/** `domain/event_closing.py` (#211): `POST /events/{id}/close`. */
const MAX_REMOVALS_ON_CLOSE = 33;
const REMOVAL_MAX_ID = 64;
const MSG_REMOVALS_REQUIRED = 'Campo obrigatório: Presenças a remover';
const MSG_REMOVALS_INVALID = 'Presenças a remover: valor inválido';
const MSG_REMOVALS_REPEATED = 'Presenças a remover: aluno repetido';
const MSG_TOO_MANY_REMOVALS = `Não é possível remover mais de ${String(MAX_REMOVALS_ON_CLOSE)} presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro.`;
const MSG_EVENT_ALREADY_CLOSED = 'O evento já está encerrado.';
const MSG_IN_PROGRESS_LIST_CHANGED =
  'A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar.';

/**
 * The mock does not compute eligibility (RN001–RN004 live in the backend). A student
 * created here, or whose dates or graduation changed, gets this fixed answer instead.
 */
function unknownEligibility(): Eligibility {
  return {
    eligible: false,
    kind: null,
    target_belt_id: null,
    target_belt_name: null,
    reasons: ['Elegibilidade não calculada no modo simulado'],
  };
}

/** Validation error with the backend pt-BR message (answered as 400). */
class MockValidationError extends Error {}

/** Conflict with the backend pt-BR message (answered as 409). */
class MockConflictError extends Error {}

/** Not found with the backend pt-BR message (answered as 404). */
class MockNotFoundError extends Error {}

type Payload = Record<string, unknown>;
type StudentFields = Pick<
  Student,
  | 'full_name'
  | 'birth_date'
  | 'current_belt_id'
  | 'current_belt_since'
  | 'stripes'
  | 'federation_id'
  | 'active'
>;

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim());
}

/** Python counts code points, not UTF-16 units. */
function lengthOf(text: string): number {
  return Array.from(text).length;
}

function requiredStr(payload: Payload, field: string, label: string, maxLen: number): string {
  const value = payload[field];
  if (isBlank(value)) throw new MockValidationError(`Campo obrigatório: ${label}`);
  if (typeof value !== 'string') throw new MockValidationError(`${label}: valor inválido`);
  const trimmed = value.trim();
  if (lengthOf(trimmed) > maxLen) {
    throw new MockValidationError(`${label}: máximo de ${maxLen} caracteres`);
  }
  return trimmed;
}

function optionalStr(payload: Payload, field: string, label: string, maxLen: number) {
  return isBlank(payload[field]) ? null : requiredStr(payload, field, label, maxLen);
}

function dateField(payload: Payload, field: string, label: string): string {
  const value = payload[field];
  if (value === null || value === undefined || value === '') {
    throw new MockValidationError(`Campo obrigatório: ${label}`);
  }
  if (typeof value !== 'string' || !parseIsoDate(value)) {
    throw new MockValidationError(`${label}: data inválida (use AAAA-MM-DD)`);
  }
  return value;
}

function stripesField(payload: Payload): number {
  const value = payload.stripes;
  if (value === null || value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MockValidationError('Graus: deve ser um número inteiro');
  }
  if (value < 0 || value > MAX_STRIPES) {
    throw new MockValidationError(`Graus: deve estar entre 0 e ${MAX_STRIPES}`);
  }
  return value;
}

function activeField(payload: Payload): boolean {
  const value = payload.active;
  if (value === null || value === undefined) return true;
  if (typeof value !== 'boolean') throw new MockValidationError('Ativo: valor inválido');
  return value;
}

/** Same checks, in the same order, as `_parse_fields` in the backend. */
function parseStudentFields(db: MockDb, payload: Payload): StudentFields {
  const fields: StudentFields = {
    full_name: requiredStr(payload, 'full_name', 'Nome', 120),
    birth_date: dateField(payload, 'birth_date', 'Nascimento'),
    current_belt_id: requiredStr(payload, 'current_belt_id', 'Faixa atual', 64),
    current_belt_since: dateField(payload, 'current_belt_since', 'Na faixa desde'),
    stripes: stripesField(payload),
    federation_id: optionalStr(payload, 'federation_id', 'Registro na federação', 30),
    active: activeField(payload),
  };
  if (!db.belts.some((belt) => belt.id === fields.current_belt_id)) {
    throw new MockValidationError('Faixa atual: faixa não encontrada');
  }
  // RN014. `AAAA-MM-DD` strings compare like the dates they hold.
  const today = todayIso();
  if (
    fields.birth_date > today ||
    fields.current_belt_since > today ||
    fields.current_belt_since < fields.birth_date
  ) {
    throw new MockValidationError(MSG_INVALID_DATES);
  }
  return fields;
}

interface IntBounds {
  minimum?: number;
  maximum?: number;
  required?: boolean;
}

/** Like `validation.int_field` (no default: a missing optional field is `null`). */
function intField(
  payload: Payload,
  field: string,
  label: string,
  { minimum, maximum, required = true }: IntBounds,
): number | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    if (!required) return null;
    throw new MockValidationError(`Campo obrigatório: ${label}`);
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MockValidationError(`${label}: deve ser um número inteiro`);
  }
  if (minimum !== undefined && maximum !== undefined && (value < minimum || value > maximum)) {
    throw new MockValidationError(`${label}: deve estar entre ${minimum} e ${maximum}`);
  }
  if (minimum !== undefined && value < minimum) {
    throw new MockValidationError(`${label}: deve ser maior ou igual a ${minimum}`);
  }
  if (maximum !== undefined && value > maximum) {
    throw new MockValidationError(`${label}: deve ser menor ou igual a ${maximum}`);
  }
  return value;
}

function requiredInt(payload: Payload, field: string, label: string, bounds: IntBounds): number {
  const value = intField(payload, field, label, { ...bounds, required: true });
  if (value === null) throw new MockValidationError(`Campo obrigatório: ${label}`);
  return value;
}

/** Like `validation.hex_color`: `#RRGGBB`, saved in upper case. */
function hexColor(payload: Payload, field: string, label: string, required: boolean) {
  const value = payload[field];
  if (value === null || value === undefined || value === '') {
    if (required) throw new MockValidationError(`Campo obrigatório: ${label}`);
    return null;
  }
  if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
    throw new MockValidationError(`${label}: use o formato #RRGGBB`);
  }
  return value.toUpperCase();
}

function requiredHexColor(payload: Payload, field: string, label: string): string {
  const value = hexColor(payload, field, label, true);
  if (value === null) throw new MockValidationError(`Campo obrigatório: ${label}`);
  return value;
}

function levelField(payload: Payload): BeltLevel {
  const value = payload.level;
  if (value === null || value === undefined) {
    throw new MockValidationError('Campo obrigatório: Nível');
  }
  const level = BELT_LEVELS.find((candidate) => candidate === value);
  if (!level) throw new MockValidationError('Nível: valor inválido');
  return level;
}

/** The fields of `apply_belt_update` (RN015), each checked in the backend order (400). */
function parseBeltUpdate(existing: Belt, payload: Payload): Belt {
  return {
    id: existing.id,
    name: requiredStr(payload, 'name', 'Nome', 40),
    kyu: intField(payload, 'kyu', 'Kyū', { minimum: 1, maximum: 11, required: false }),
    sort_order: requiredInt(payload, 'sort_order', 'Ordem', { minimum: 0, maximum: 99 }),
    level: levelField(payload),
    min_age_years: requiredInt(payload, 'min_age_years', 'Idade mínima', {
      minimum: 0,
      maximum: 99,
    }),
    min_months_previous: requiredInt(payload, 'min_months_previous', 'Carência', {
      minimum: 0,
      maximum: 240,
    }),
    color_primary: requiredHexColor(payload, 'color_primary', 'Cor'),
    color_secondary: hexColor(payload, 'color_secondary', 'Cor das pontas', false),
  };
}

/**
 * Whether the body changes what only the admin master may change (#142): name, kyū, order,
 * level or colors other than the stored ones. Resending the same values is not a change.
 */
function changesMasterOnlyBeltFields(existing: Belt, updated: Belt): boolean {
  return (
    updated.name !== existing.name ||
    updated.kyu !== existing.kyu ||
    updated.sort_order !== existing.sort_order ||
    updated.level !== existing.level ||
    updated.color_primary !== existing.color_primary ||
    updated.color_secondary !== existing.color_secondary
  );
}

/** Name and order unique among the belts (409, RN015). */
function ensureBeltUnique(updated: Belt, belts: readonly Belt[]): void {
  for (const other of belts) {
    if (other.id === updated.id) continue;
    // Python `casefold` and JS `toLocaleLowerCase` agree on the belt names in use.
    if (other.name.toLocaleLowerCase('pt-BR') === updated.name.toLocaleLowerCase('pt-BR')) {
      throw new MockConflictError(MSG_BELT_NAME_TAKEN);
    }
    if (other.sort_order === updated.sort_order) {
      throw new MockConflictError(MSG_BELT_ORDER_TAKEN);
    }
  }
}

function requirementKindField(payload: Payload): RequirementKind {
  const value = payload.kind;
  if (value === null || value === undefined) {
    throw new MockValidationError('Campo obrigatório: Tipo');
  }
  const kind = REQUIREMENT_KINDS.find((candidate) => candidate === value);
  if (!kind) throw new MockValidationError('Tipo: valor inválido');
  return kind;
}

/**
 * Same checks, in the same order, as `build_requirement` (RN017): the belt (required, then
 * existing), the default order that no longer fits, the kind, the texts and the order.
 */
function buildRequirement(
  payload: Payload,
  belts: readonly Belt[],
  id: string,
  defaultSortOrder: number,
  profileId: string,
): Requirement {
  const beltId = requiredStr(payload, 'belt_id', 'Faixa', 64);
  if (!belts.some((belt) => belt.id === beltId)) {
    throw new MockValidationError('Faixa: faixa não encontrada');
  }
  const omitted = payload.sort_order === null || payload.sort_order === undefined;
  if (omitted && defaultSortOrder > REQUIREMENT_MAX_SORT_ORDER) {
    throw new MockValidationError(MSG_DEFAULT_SORT_ORDER_FULL);
  }
  const kind = requirementKindField(payload);
  const category = requiredStr(payload, 'category', 'Categoria', REQUIREMENT_MAX_CATEGORY);
  const description = requiredStr(payload, 'description', 'Descrição', REQUIREMENT_MAX_TEXT);
  const expected = optionalStr(
    payload,
    'expected_answer',
    'Resposta esperada',
    REQUIREMENT_MAX_TEXT,
  );
  const sortOrder = omitted
    ? defaultSortOrder
    : requiredInt(payload, 'sort_order', 'Ordem', {
        minimum: 0,
        maximum: REQUIREMENT_MAX_SORT_ORDER,
      });
  return {
    id,
    belt_id: beltId,
    kind,
    category,
    description,
    expected_answer: expected,
    sort_order: sortOrder,
    profile_id: profileId,
  };
}

/** The profile of a stored item: one written before the profiles is the main one's. */
function profileOf(item: Requirement): string {
  return item.profile_id ?? MAIN_PROFILE_ID;
}

/**
 * Like `_next_sort_order`: the largest order of the belt in the profile plus one (1 for an
 * empty belt).
 */
function nextSortOrder(db: MockDb, beltId: string, profileId: string): number {
  const orders = db.requirements
    .filter((item) => item.belt_id === beltId && profileOf(item) === profileId)
    .map((item) => item.sort_order);
  return Math.max(0, ...orders) + 1;
}

/** Like `get_profile`: the main one (never stored) or a stored one; the id is compared exactly. */
function findProfile(db: MockDb, id: string): RequirementProfile | null {
  if (id === MAIN_PROFILE_ID) return { ...MAIN_PROFILE };
  return db.requirementProfiles.find((profile) => profile.id === id) ?? null;
}

/**
 * Like `list_profiles` (`sorted_profiles`): the main one first, then the others by
 * `name_sort_key`, ignoring case and accents ("Álvaro" before "beta"), by code point ("Perfil
 * (antigo)" before "Perfil - novo"), then by the name as written and the id.
 */
function listProfiles(db: MockDb): RequirementProfile[] {
  const others = [...db.requirementProfiles].sort(compareByName);
  return [{ ...MAIN_PROFILE }, ...others.map((profile) => ({ ...profile }))];
}

/**
 * Like `profile_id_field`: absent, `null` or blank is `null`; any other value that is not a
 * string, or one too long, is refused (400); else the id, trimmed.
 */
function optionalProfileIdField(payload: Payload): string | null {
  const value = payload.profile_id;
  if (isBlank(value)) return null;
  if (typeof value !== 'string') throw new MockValidationError(MSG_PROFILE_FIELD);
  if (lengthOf(value.trim()) > MAX_PROFILE_ID) {
    throw new MockValidationError(`Perfil: máximo de ${MAX_PROFILE_ID} caracteres`);
  }
  return value.trim();
}

/** `optionalProfileIdField`, where absent, `null` or blank is the main profile. */
function profileIdField(payload: Payload): string {
  return optionalProfileIdField(payload) ?? MAIN_PROFILE_ID;
}

/**
 * Like `_check_profile` of `handlers/events.py` (`resolve_profile`, `check_profile_usable`): an
 * event starts using a profile only when it exists (404; the id compared exactly) and is ready
 * (409 while it is being deleted, or while it copies, stalled or not).
 */
function eventProfileRefusal(db: MockDb, profileId: string): Response | null {
  const profile = findProfile(db, profileId);
  if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
  if (profile.status === 'DELETING') return errorResponse(409, MSG_EVENT_PROFILE_DELETING);
  if (profile.status !== 'READY') return errorResponse(409, MSG_EVENT_PROFILE_COPYING);
  return null;
}

/**
 * Like `check_can_edit` (RN017, #144): the main profile's items are the admin master's; a
 * profile copying or being deleted keeps its items as they are.
 */
function itemWriteRefusal(profile: RequirementProfile, claims: MockClaims): Response | null {
  if (profile.is_main && !isMasterFromGroups(claims['cognito:groups'])) {
    return errorResponse(403, MSG_MAIN_PROFILE_MASTER_ONLY);
  }
  if (profile.status === 'COPYING') return errorResponse(409, MSG_PROFILE_COPYING);
  if (profile.status === 'DELETING') return errorResponse(409, MSG_PROFILE_ITEMS_DELETING);
  return null;
}

/**
 * One step of a copy going on, as the background copy writes it (#144): the next
 * `MOCK_COPY_STEP` items of the source that are not in the profile yet, in belt and sheet
 * order, with the progress; the last step makes the profile `READY`. A stalled copy does not
 * move (until a test or a resume says so).
 */
function advanceCopy(db: MockDb, profile: RequirementProfile): void {
  if (profile.status !== 'COPYING' || profile.copy_stalled) return;
  const sourceId = profile.source_profile_id ?? MAIN_PROFILE_ID;
  const source = sortRequirements(
    db,
    db.requirements.filter((item) => profileOf(item) === sourceId),
  );
  const present = new Set(
    db.requirements.filter((item) => profileOf(item) === profile.id).map((item) => item.id),
  );
  const missing = source.filter(
    (item) => !present.has(mockCopiedRequirementId(profile.id, item.id)),
  );
  const step = missing.slice(0, MOCK_COPY_STEP);
  db.requirements.push(...step.map((item) => mockCopyOf(item, profile.id)));
  profile.copied_items = present.size + step.length;
  profile.total_items = source.length;
  profile.copy_updated_at = utcNowIso();
  if (step.length === missing.length) profile.status = 'READY';
}

/**
 * Like `plan_new_profile` (#144): the source (absent or blank: the main one) exists (404), is not
 * being deleted (409) and has finished its copy (409); then the limit of 3 profiles, every stored
 * one counting whatever its status (409; it wins over a taken name); then the name, unique
 * without case and accents, "Principal" included (`checkNameAvailable`, 409). The new profile is
 * `COPYING` from its source, its copy just started (no progress yet).
 */
function planNewProfile(
  db: MockDb,
  name: string,
  sourceId: string | null,
  createdBy: string,
): RequirementProfile {
  const source = findProfile(db, sourceId ?? MAIN_PROFILE_ID);
  if (!source) throw new MockNotFoundError(MSG_SOURCE_PROFILE_NOT_FOUND);
  if (source.status === 'DELETING') throw new MockConflictError(MSG_SOURCE_PROFILE_DELETING);
  if (source.status !== 'READY') throw new MockConflictError(MSG_SOURCE_PROFILE_COPYING);
  if (1 + db.requirementProfiles.length >= MAX_PROFILES) {
    throw new MockConflictError(MSG_PROFILE_LIMIT);
  }
  checkNameAvailable(db, name);
  const now = utcNowIso();
  return {
    id: crypto.randomUUID(),
    name,
    is_main: false,
    status: 'COPYING',
    source_profile_id: source.id,
    created_by: createdBy,
    created_at: now,
    copy_updated_at: now,
    copied_items: null,
    total_items: null,
    copy_stalled: false,
    delete_updated_at: null,
    delete_stalled: false,
  };
}

/**
 * Like `check_name_available`: a name another profile has, without case and accents as the API
 * folds it (`foldName`, the `fold_name` of the API: "Straße" and "Strasse" are the same name,
 * "⭐️" and "⭐" are not), "Principal" included, is refused (409). The profile `exceptId` does not
 * count: its own name in another case or accents is still its own.
 */
function checkNameAvailable(db: MockDb, name: string, exceptId?: string): void {
  const folded = foldName(name);
  if (
    [MAIN_PROFILE, ...db.requirementProfiles].some(
      (item) => item.id !== exceptId && foldName(item.name) === folded,
    )
  ) {
    throw new MockConflictError(MSG_PROFILE_NAME_TAKEN);
  }
}

/**
 * Like `renamed` (#144): the profile, read again with the name (404 if it went away meanwhile),
 * is not being deleted (409) and no other profile has the name (409). The same name writes
 * nothing; any other (its own in another case or accents too) is written, and the list orders it
 * by the new name (`listProfiles`). Renaming is allowed during the copy.
 */
function renameProfile(db: MockDb, id: string, name: string): RequirementProfile {
  const profile = db.requirementProfiles.find((item) => item.id === id);
  if (!profile) throw new MockNotFoundError(MSG_PROFILE_NOT_FOUND);
  if (profile.status === 'DELETING') throw new MockConflictError(MSG_PROFILE_DELETING);
  checkNameAvailable(db, name, id);
  if (profile.name !== name) profile.name = name;
  return profile;
}

/**
 * Like `check_can_resume`: only a stalled copy is resumed. A profile being deleted (409), ready
 * (409, the main one too) or whose copy shows signs of life (409) is refused.
 */
function resumeRefusal(profile: RequirementProfile): Response | null {
  if (profile.status === 'DELETING') return errorResponse(409, MSG_PROFILE_DELETING);
  if (profile.status !== 'COPYING') return errorResponse(409, MSG_PROFILE_READY);
  if (!profile.copy_stalled) return errorResponse(409, MSG_COPY_IN_PROGRESS);
  return null;
}

/**
 * Like `plan_deletion` and the reading of the events (`any_event_uses_profile`) of
 * `delete_profile`, for a profile not being deleted yet (#144): its copy going on (409; a stalled
 * copy may be deleted), another profile still copying from it (409, the copy going on or
 * stalled), an event that uses it, open or closed (409; an event without a profile is the main
 * one's and never blocks).
 */
function deletionRefusal(db: MockDb, profile: RequirementProfile): Response | null {
  if (profile.status === 'COPYING' && !profile.copy_stalled) {
    return errorResponse(409, MSG_DELETE_COPY_IN_PROGRESS);
  }
  if (
    db.requirementProfiles.some(
      (other) => other.status === 'COPYING' && other.source_profile_id === profile.id,
    )
  ) {
    return errorResponse(409, MSG_PROFILE_IS_COPY_SOURCE);
  }
  if (db.events.some((event) => eventProfileOf(event) === profile.id)) {
    return errorResponse(409, MSG_PROFILE_IN_USE);
  }
  return null;
}

/**
 * The profile goes to `DELETING`, confirmed (no event uses it), and the background deletion
 * starts: its first sign of life now. With `stallNextDeletion` (once), the start fails as when
 * the API cannot invoke the function: no sign of life, `delete_stalled` at once. A copy stalled
 * before is no longer a copy (`copy_stalled` is only computed for `COPYING`).
 */
function startDeletion(db: MockDb, profile: RequirementProfile): void {
  const failed = db.stallNextDeletion === true;
  db.stallNextDeletion = false;
  profile.status = 'DELETING';
  profile.copy_stalled = false;
  profile.delete_updated_at = failed ? null : utcNowIso();
  profile.delete_stalled = failed;
}

/**
 * One step of a deletion going on, as the background deletion does it (#144): the next
 * `MOCK_DELETE_STEP` items of the profile, never one with answers (it stays, and the deletion
 * stops there, as `BLOCKED`), with the new sign of life. A read that finds nothing left to delete
 * takes the profile out (the name and its place free): `true`, and the read answers 404. A stalled
 * deletion does not move (until a test or a resume says so).
 */
function advanceDeletion(db: MockDb, profile: RequirementProfile): boolean {
  if (profile.status !== 'DELETING' || profile.delete_stalled) return false;
  const items = db.requirements.filter((item) => profileOf(item) === profile.id);
  const deletable = items.filter((item) => !hasAnswers(db, item.id));
  if (items.length === 0) {
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== profile.id);
    return true;
  }
  if (deletable.length === 0) return false;
  const step = new Set(deletable.slice(0, MOCK_DELETE_STEP).map((item) => item.id));
  db.requirements = db.requirements.filter((item) => !step.has(item.id));
  profile.delete_updated_at = utcNowIso();
  return false;
}

/** Like the `answer_count` of the requirement: whether an exam has an answer for it. */
function hasAnswers(db: MockDb, requirementId: string): boolean {
  return db.answers.some((item) => item.requirement_id === requirementId);
}

/** Like `sort_requirements`: belt order, then sheet order, then id. */
function sortRequirements(db: MockDb, items: readonly Requirement[]): Requirement[] {
  const beltOrder = new Map(db.belts.map((belt) => [belt.id, belt.sort_order]));
  const position = (item: Requirement) => beltOrder.get(item.belt_id) ?? db.belts.length;
  return [...items].sort((a, b) => {
    if (position(a) !== position(b)) return position(a) - position(b);
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

async function readPayload(request: Request): Promise<Payload> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new MockValidationError(MSG_INVALID_BODY);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new MockValidationError(MSG_INVALID_BODY);
  }
  return body as Payload;
}

function graduationChanged(before: Student, after: StudentFields): boolean {
  return (
    before.current_belt_id !== after.current_belt_id ||
    before.current_belt_since !== after.current_belt_since ||
    before.stripes !== after.stripes
  );
}

function isExaminer(claims: MockClaims): boolean {
  return claims['cognito:groups'].includes(EXAMINER_GROUP);
}

/** Like `ensure_can_access`: someone else's student is reported as not found. */
function findAccessible(db: MockDb, id: unknown, claims: MockClaims): MockStudent | null {
  const item = db.students.find((candidate) => candidate.student.id === id);
  if (!item || (!isExaminer(claims) && item.student.owner_id !== claims.sub)) return null;
  return item;
}

/** Run a write handler, answering validation errors with 400 and conflicts with 409. */
async function withValidation(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MockValidationError) return badRequest(error.message);
    if (error instanceof MockNotFoundError) return errorResponse(404, error.message);
    if (error instanceof MockConflictError) return errorResponse(409, error.message);
    throw error;
  }
}

const nameCollator = new Intl.Collator('pt-BR', { sensitivity: 'base' });

function toView(db: MockDb, item: MockStudent, reference: string): StudentView {
  const belt = db.belts.find((candidate) => candidate.id === item.student.current_belt_id);
  return {
    ...item.student,
    current_belt_name: belt?.name ?? null,
    age: ageInYears(item.student.birth_date, reference),
    eligibility: item.eligibility,
  };
}

/**
 * Like `exam_in_progress` of `GET /students` (#198): the student's exam in progress (one at
 * most, RN005), in any event, with the event's current name and date; `null` in the event
 * fields when the event is gone.
 */
function examInProgressOf(db: MockDb, studentId: string): ExamInProgress | null {
  const exam = db.exams.find(
    (item) => item.student_id === studentId && item.status === 'IN_PROGRESS',
  );
  if (!exam) return null;
  const event = db.events.find((item) => item.id === exam.event_id);
  if (!event) return { exam_id: exam.id, event_id: null, event_name: null, event_date: null };
  return {
    exam_id: exam.id,
    event_id: event.id,
    event_name: event.name,
    event_date: event.exam_date,
  };
}

/** The 409 of a student held by an exam in progress in another event (RN005, #198). */
function heldElsewhereMessage(held: ExamInProgress): string {
  const { event_name: name, event_date: date } = held;
  if (name === null || date === null) return MSG_HELD_IN_UNKNOWN_EVENT;
  return `O aluno já tem um exame em andamento no evento ${name} (${formatDate(date)}). Decida esse exame ou remova a presença primeiro.`;
}

/** The 409 of closing an open event with exams in progress (RN008a, RN016, #198). */
function closingRefusalMessage(inProgress: number): string {
  const who = inProgress === 1 ? '1 aluno' : `${String(inProgress)} alunos`;
  return `Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de ${who} primeiro.`;
}

/** One item of `remove_attendance_of` (`AttendanceToRemove` in `domain/event_closing.py`). */
interface MockRemoval {
  student_id: string;
  exam_id: string;
}

/** Like `_id`: a non-empty text of at most 64 characters, compared as sent (not trimmed). */
function removalId(entry: Payload, field: string): string {
  const value = entry[field];
  if (typeof value !== 'string' || !value.trim() || lengthOf(value) > REMOVAL_MAX_ID) {
    throw new MockValidationError(MSG_REMOVALS_INVALID);
  }
  return value;
}

/**
 * Like `parse_removals` (#211), in its order: missing or null; not a list; more than 33 (before
 * looking at any item); an item that is not an object, or with an invalid id; a repeated student.
 */
function parseRemovals(payload: Payload): MockRemoval[] {
  const value: unknown = payload.remove_attendance_of;
  if (value === null || value === undefined) throw new MockValidationError(MSG_REMOVALS_REQUIRED);
  if (!Array.isArray(value)) throw new MockValidationError(MSG_REMOVALS_INVALID);
  const entries: readonly unknown[] = value;
  if (entries.length > MAX_REMOVALS_ON_CLOSE) {
    throw new MockValidationError(MSG_TOO_MANY_REMOVALS);
  }
  const removals = entries.map((entry): MockRemoval => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new MockValidationError(MSG_REMOVALS_INVALID);
    }
    const item = entry as Payload;
    return { student_id: removalId(item, 'student_id'), exam_id: removalId(item, 'exam_id') };
  });
  if (new Set(removals.map((removal) => removal.student_id)).size !== removals.length) {
    throw new MockValidationError(MSG_REMOVALS_REPEATED);
  }
  return removals;
}

/**
 * Like `exams_to_remove`: the exams in progress of the event, only when they are exactly the
 * requested ones (the same students, each with the same exam id); `null` when the lists differ.
 */
function examsToRemove(db: MockDb, eventId: string, requested: readonly MockRemoval[]) {
  const inProgress = new Map(
    db.exams
      .filter((exam) => exam.event_id === eventId && exam.status === 'IN_PROGRESS')
      .map((exam) => [exam.student_id, exam]),
  );
  const chosen: Exam[] = [];
  for (const item of requested) {
    const exam = inProgress.get(item.student_id);
    if (exam?.id !== item.exam_id) return null;
    chosen.push(exam);
  }
  return chosen.length === inProgress.size ? chosen : null;
}

/** Like `utc_now_iso`: UTC to the second, `2026-11-03T12:00:00+00:00`. */
function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

/** Like `_status` in `domain/events.py`: absent (or `null`) is the fallback. */
function eventStatusField(payload: Payload, fallback: EventStatus): EventStatus {
  const value = payload.status;
  if (value === null || value === undefined) return fallback;
  const status = EVENT_STATUSES.find((candidate) => candidate === value);
  if (!status) throw new MockValidationError('Situação: valor inválido');
  return status;
}

/**
 * Like `create_event`: name, then date, then status (default `OPEN`), then the profile (default:
 * the main one, stored as the API stores it). `has_exams` in the body is ignored, as `id` and
 * `created_at`. Whether the profile may be used is checked by the caller (`eventProfileRefusal`).
 */
function buildEvent(payload: Payload): MockEvent {
  const name = requiredStr(payload, 'name', 'Nome', EVENT_MAX_NAME);
  const examDate = dateField(payload, 'exam_date', 'Data do exame');
  const status = eventStatusField(payload, 'OPEN');
  const profileId = profileIdField(payload);
  const now = utcNowIso();
  return {
    id: crypto.randomUUID(),
    name,
    exam_date: examDate,
    status,
    created_at: now,
    updated_at: now,
    profile_id: profileId,
  };
}

/**
 * Like `edits_name` (#221): the body renames the event when `name` is present and not `null`.
 * Absent or `null`, the stored name is kept ("Encerrar" / "Reabrir" send only the status).
 */
function editsEventName(payload: Payload): boolean {
  return payload.name !== null && payload.name !== undefined;
}

/**
 * Like `update_event`: name, status (a closed event may be reopened) and profile; the same
 * `exam_date` may be resent, another one is refused. Checked in the API's order: `name` (only
 * when sent: blank is still "Campo obrigatório: Nome"), `status`, `exam_date`, then
 * `profile_id` (absent, `null` or blank keeps the stored one). Only another profile is written,
 * as the API writes `profile_id` only in a change of profile; the caller checks it
 * (`eventProfileRefusal`, the event's exams). `has_exams` in the body is ignored.
 */
function applyEventUpdate(existing: MockEvent, payload: Payload): MockEvent {
  const name = editsEventName(payload)
    ? requiredStr(payload, 'name', 'Nome', EVENT_MAX_NAME)
    : existing.name;
  const status = eventStatusField(payload, existing.status);
  const rawDate = payload.exam_date;
  if (rawDate !== null && rawDate !== undefined && rawDate !== '') {
    const examDate = dateField(payload, 'exam_date', 'Data do exame');
    if (examDate !== existing.exam_date) throw new MockValidationError(MSG_EVENT_DATE_LOCKED);
  }
  const requested = optionalProfileIdField(payload);
  const changesProfile = requested !== null && requested !== eventProfileOf(existing);
  return {
    ...existing,
    name,
    status,
    updated_at: utcNowIso(),
    ...(changesProfile ? { profile_id: requested } : {}),
  };
}

/** Like `ExamEvent.profile_id` as read: an event stored without one is the main profile's. */
function eventProfileOf(event: MockEvent): string {
  return event.profile_id ?? MAIN_PROFILE_ID;
}

/**
 * Like the `exam_count` of the event, as `has_exams` and the lock of its profile read it (#144,
 * step 4d-1): an attendance adds an exam (RN005), its removal takes it away (RN020, also when
 * closing, #211), and a decided exam stays. So whether the event has exams is whether it has any.
 */
function eventHasExams(db: MockDb, eventId: string): boolean {
  return db.exams.some((exam) => exam.event_id === eventId);
}

/**
 * Like `ExamEvent.to_dict`: the stored event with its profile (`main` when stored without one)
 * and `has_exams`, computed now from its exams (a `has_exams` stored by hand is ignored).
 */
function eventView(db: MockDb, event: MockEvent): ExamEvent {
  return { ...event, profile_id: eventProfileOf(event), has_exams: eventHasExams(db, event.id) };
}

/** Like `sort_events`: most recent `exam_date` first, then the newest created, then id. */
function sortEvents(events: MockEvent[]): MockEvent[] {
  const key = (event: MockEvent) => `${event.exam_date}|${event.created_at}|${event.id}`;
  return [...events].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
}

/** Like `name_sort_key`: folded name, then the original name, then the student id. */
function compareExamViews(a: ExamView, b: ExamView): number {
  const keys = (view: ExamView) => {
    const name = view.student_name ?? '';
    return [foldText(name), name, view.student_id];
  };
  const [ka, kb] = [keys(a), keys(b)];
  for (let i = 0; i < ka.length; i++) {
    const [x = '', y = ''] = [ka[i], kb[i]];
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function examView(db: MockDb, exam: Exam): ExamView {
  const item = db.students.find((candidate) => candidate.student.id === exam.student_id);
  return { ...exam, student_name: item?.student.full_name ?? null };
}

/**
 * Like `scoring.score`: correct ÷ items of the kind × 100, one decimal rounded half up;
 * unmarked items count as not correct; `null` without items of the kind (RN007).
 */
function kindSummary(items: readonly ExamSheetItem[], kind: RequirementKind): KindSummary {
  const ofKind = items.filter((item) => item.kind === kind);
  const marked = ofKind.filter((item) => item.answer !== null);
  const correct = marked.filter((item) => item.answer?.correct).length;
  const total = ofKind.length;
  // Integer math first: `correct * 1000 / total` is exact whenever the result ends in .5.
  const percent = total === 0 ? null : Math.round((correct * 1000) / total) / 10;
  return { kind, total, marked: marked.length, correct, percent };
}

function examSummary(items: readonly ExamSheetItem[]): ExamSummary {
  return { THEORY: kindSummary(items, 'THEORY'), PRACTICE: kindSummary(items, 'PRACTICE') };
}

/**
 * Like `get_exam_sheet`: the exam, the event, the student, the target belt and the items. The
 * items are the target belt's in the event's profile (`sheet_profile_id`, #144): those of another
 * profile, the main one included, are not on the sheet nor in the percentage.
 */
function examSheet(db: MockDb, event: MockEvent, exam: Exam): ExamSheet {
  const item = db.students.find((candidate) => candidate.student.id === exam.student_id);
  const profileId = eventProfileOf(event);
  const items: ExamSheetItem[] = db.requirements
    .filter(
      (requirement) =>
        requirement.belt_id === exam.target_belt_id && profileOf(requirement) === profileId,
    )
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((requirement) => {
      const mark = db.answers.find(
        (candidate) => candidate.exam_id === exam.id && candidate.requirement_id === requirement.id,
      );
      const answer = mark
        ? {
            requirement_id: mark.requirement_id,
            correct: mark.correct,
            marked_by: mark.marked_by,
            marked_at: mark.marked_at,
          }
        : null;
      return { ...requirement, answer };
    });
  return {
    exam: examView(db, exam),
    event: eventView(db, event),
    student: item
      ? {
          id: item.student.id,
          full_name: item.student.full_name,
          birth_date: item.student.birth_date,
        }
      : null,
    target_belt: db.belts.find((belt) => belt.id === exam.target_belt_id) ?? null,
    items,
    summary: examSummary(items),
  };
}

type MarkingContext =
  { error: Response } | { error: null; event: MockEvent; exam: Exam; requirementId: string };

/** Like `_marking_context`: 404 for the event, the exam, then the requirement. */
function markingContext(
  db: MockDb,
  params: Record<string, string | readonly string[] | undefined>,
): MarkingContext {
  const event = db.events.find((candidate) => candidate.id === params.id);
  if (!event) return { error: errorResponse(404, MSG_EVENT_NOT_FOUND) };
  const exam = db.exams.find(
    (candidate) => candidate.event_id === event.id && candidate.student_id === params.studentId,
  );
  if (!exam) return { error: errorResponse(404, MSG_EXAM_NOT_FOUND) };
  const requirement = db.requirements.find((candidate) => candidate.id === params.requirementId);
  if (!requirement) return { error: errorResponse(404, MSG_REQUIREMENT_NOT_FOUND) };
  return { error: null, event, exam, requirementId: requirement.id };
}

/**
 * Like `ensure_can_mark`: decided exam (RN010), closed event (RN016), item of another belt (whatever
 * its profile), item of a profile other than the event's (#144; the main one's too, in an event of
 * another profile).
 */
function markingRefusal(db: MockDb, event: MockEvent, exam: Exam, requirementId: string) {
  if (exam.status !== 'IN_PROGRESS') return errorResponse(409, MSG_EXAM_DECIDED);
  if (event.status !== 'OPEN') return badRequest(MSG_EVENT_CLOSED);
  const requirement = db.requirements.find((candidate) => candidate.id === requirementId);
  if (requirement?.belt_id !== exam.target_belt_id) return badRequest(MSG_ITEM_NOT_IN_BELT);
  if (profileOf(requirement) !== eventProfileOf(event)) {
    return badRequest(MSG_ITEM_NOT_IN_PROFILE);
  }
  return null;
}

/** Like `get_settings`: the sensei is active while among the examiners (`admin`, enabled). */
function settingsView(db: MockDb): AcademySettings {
  const id = db.settings.sensei_user_id;
  const examiner = id ? db.examiners.find((candidate) => candidate.id === id) : undefined;
  return {
    ...db.settings,
    sensei: id
      ? {
          id,
          email: examiner?.email ?? null,
          name: examiner?.name ?? null,
          active: examiner !== undefined,
        }
      : null,
  };
}

/** Like `parse_settings`: every field replaced; optional ones blank or `null` become `null`. */
function parseSettings(payload: Payload) {
  return {
    academy_name: requiredStr(
      payload,
      'academy_name',
      'Nome da academia',
      SETTINGS_MAX_ACADEMY_NAME,
    ),
    sensei_user_id: optionalStr(payload, 'sensei_user_id', 'Sensei', SETTINGS_MAX_SENSEI_USER_ID),
    certificate_city: optionalStr(
      payload,
      'certificate_city',
      'Cidade do certificado',
      SETTINGS_MAX_CERTIFICATE_CITY,
    ),
  };
}

function logoSlot(value: unknown): LogoSlot | null {
  return LOGO_SLOTS.find((slot) => slot === value) ?? null;
}

/** Like `detect_content_type`: the type read from the first bytes, or null. */
function detectImageType(bytes: Uint8Array): ImageContentType | null {
  const found = IMAGE_SIGNATURES.find(([, signature]) =>
    signature.every((value, index) => bytes[index] === value),
  );
  return found ? found[0] : null;
}

/** Like `parse_image_upload` (RN012): the declared type must match the bytes; up to 2 MB. */
function parseImageUpload(payload: Payload): {
  content_type: ImageContentType;
  data: string;
  size: number;
} {
  const contentType = payload.content_type;
  const data = payload.data;
  if ((contentType !== 'image/png' && contentType !== 'image/jpeg') || typeof data !== 'string') {
    throw new MockValidationError(MSG_INVALID_IMAGE);
  }
  if (!data || data.length > MAX_BASE64_CHARS || !STRICT_BASE64.test(data)) {
    throw new MockValidationError(MSG_INVALID_IMAGE);
  }
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
    throw new MockValidationError(MSG_INVALID_IMAGE);
  }
  if (detectImageType(bytes) !== contentType) throw new MockValidationError(MSG_INVALID_IMAGE);
  return { content_type: contentType, data, size: bytes.length };
}

/**
 * The body of a route that checks the 3 MiB limit before reading the JSON; null when it is
 * too big (413).
 */
async function readLimitedPayload(request: Request): Promise<Payload | null> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new MockValidationError(MSG_INVALID_BODY);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new MockValidationError(MSG_INVALID_BODY);
  }
  return body as Payload;
}

function logoMeta(slot: LogoSlot, logo: MockLogo): LogoMeta {
  return {
    slot,
    content_type: logo.content_type,
    size: logo.size,
    updated_at: logo.updated_at,
    updated_by: logo.updated_by,
  };
}

/** Optional note up to 500 characters, trimmed; blank means none. */
function decisionNotes(payload: Payload): string | null {
  const value = payload.notes;
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new MockValidationError('Observação: valor inválido');
  const trimmed = value.trim();
  if (lengthOf(trimmed) > NOTES_MAX) {
    throw new MockValidationError(`Observação: máximo de ${NOTES_MAX} caracteres`);
  }
  return trimmed || null;
}

/** Like `history_entry` in `domain/history.py`: names `null` when the event or belt is gone. */
function historyEntry(db: MockDb, exam: Exam, event: ExamEvent | undefined): StudentHistoryEntry {
  const beltName = (id: string) => db.belts.find((belt) => belt.id === id)?.name ?? null;
  const { source_belt_id: sourceBelt, source_belt_since: since, source_stripes: stripes } = exam;
  return {
    event_id: exam.event_id,
    event_name: event?.name ?? null,
    exam_date: event?.exam_date ?? null,
    target_belt_id: exam.target_belt_id,
    target_belt_name: beltName(exam.target_belt_id),
    kind: exam.kind,
    status: exam.status,
    decided_by_id: exam.decided_by_id,
    decided_at: exam.decided_at,
    notes: exam.notes,
    created_at: exam.created_at,
    source:
      sourceBelt !== null && since !== null && stripes !== null
        ? { belt_id: sourceBelt, belt_name: beltName(sourceBelt), belt_since: since, stripes }
        : null,
  };
}

/**
 * Like `student_history`: every exam of the student (also in progress), by the event's
 * `exam_date`, most recent first; on the same date the newest attendance (`created_at`), then
 * `event_id`, all descending. Exams whose event is gone have no date and go last.
 */
function studentHistory(db: MockDb, studentId: string): StudentHistoryEntry[] {
  const rows = db.exams
    .filter((exam) => exam.student_id === studentId)
    .map((exam) => ({ exam, event: db.events.find((event) => event.id === exam.event_id) }));
  const key = ({ exam, event }: (typeof rows)[number]) => [
    event ? '1' : '0',
    event?.exam_date ?? '',
    exam.created_at,
    exam.event_id,
  ];
  rows.sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    for (let i = 0; i < ka.length; i++) {
      const [x = '', y = ''] = [ka[i], kb[i]];
      if (x !== y) return x < y ? 1 : -1;
    }
    return 0;
  });
  return rows.map(({ exam, event }) => historyEntry(db, exam, event));
}

/**
 * Like `exam_notices` in `domain/notices.py` (RN019): one notice per open event, nearest date
 * first (then the id), for an active student. An exam in progress in another event leaves no
 * notice; the exam of the event keeps its notice until the decision, with the target and the
 * kind stored in it; without an exam there, the notice holds for an eligible student.
 *
 * The mock does not compute eligibility: it uses the student's fixed one for every event,
 * where the API evaluates RN001–RN004 on the date of each event.
 */
function examNotices(db: MockDb, item: MockStudent): ExamNotice[] {
  if (!item.student.active) return [];
  const beltName = (id: string) => db.belts.find((belt) => belt.id === id)?.name ?? null;
  const exams = db.exams.filter((exam) => exam.student_id === item.student.id);
  const inProgress = exams
    .filter((exam) => exam.status === 'IN_PROGRESS')
    .map((exam) => exam.event_id);
  const openEvents = db.events
    .filter((event) => event.status === 'OPEN')
    .sort((a, b) => {
      if (a.exam_date !== b.exam_date) return a.exam_date < b.exam_date ? -1 : 1;
      if (a.id === b.id) return 0;
      return a.id < b.id ? -1 : 1;
    });

  const notices: ExamNotice[] = [];
  for (const event of openEvents) {
    if (inProgress.some((eventId) => eventId !== event.id)) continue;
    const notice = (targetBeltId: string, targetBeltName: string | null, kind: Exam['kind']) => {
      notices.push({
        event_id: event.id,
        event_name: event.name,
        event_date: event.exam_date,
        target_belt_id: targetBeltId,
        target_belt_name: targetBeltName,
        kind,
      });
    };
    const exam = exams.find((candidate) => candidate.event_id === event.id);
    if (exam) {
      if (exam.status === 'IN_PROGRESS') {
        notice(exam.target_belt_id, beltName(exam.target_belt_id), exam.kind);
      }
      continue;
    }
    const { eligible, target_belt_id: target, target_belt_name: name, kind } = item.eligibility;
    if (eligible && target !== null && kind !== null) notice(target, name, kind);
  }
  return notices;
}

/** The student's graduation is still the one of the attendance (exams with the source). */
function sameGraduation(exam: Exam, student: Student): boolean {
  if (exam.source_belt_id === null) return true;
  return (
    student.current_belt_id === exam.source_belt_id &&
    student.current_belt_since === exam.source_belt_since &&
    student.stripes === exam.source_stripes
  );
}

export interface MockHandlersOptions {
  baseUrl: string;
  db?: MockDb;
}

export function createHandlers({
  baseUrl,
  db = createMockDb(),
}: MockHandlersOptions): HttpHandler[] {
  const url = (path: string) => buildApiUrl(baseUrl, path);

  return [
    http.get(url('/belts'), ({ request }) => {
      if (!claimsFrom(request)) return unauthorized();
      const belts = [...db.belts].sort((a, b) => a.sort_order - b.sort_order);
      return HttpResponse.json(belts);
    }),

    // Like `update_belt` (#142): the admin master (groups `master` and `admin`) changes every
    // field; any other examiner only the minimum age and months (RN001, RN002) and must resend
    // the rest as stored (403 otherwise). Field checks (400) come first, then the 403, then
    // the unique name and order (409); nothing is saved on an error.
    http.put(url('/belts/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const index = db.belts.findIndex((belt) => belt.id === params.id);
      const existing = db.belts[index];
      if (!existing) return errorResponse(404, MSG_BELT_NOT_FOUND);
      return withValidation(async () => {
        const updated = parseBeltUpdate(existing, await readPayload(request));
        if (
          !isMasterFromGroups(claims['cognito:groups']) &&
          changesMasterOnlyBeltFields(existing, updated)
        ) {
          return errorResponse(403, MSG_ONLY_MASTER_EDITS_BELT);
        }
        ensureBeltUnique(updated, db.belts);
        db.belts[index] = updated;
        return HttpResponse.json(updated);
      });
    }),

    http.get(url('/students'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      const params = new URL(request.url).searchParams;

      const active = params.get('active');
      if (active !== null && active !== 'true' && active !== 'false') {
        return badRequest('Filtro ativo: use true ou false');
      }
      // Like the backend, an empty value counts as absent (today).
      const reference = params.get('reference_date') || todayIso();
      if (!parseIsoDate(reference)) {
        return badRequest('Data de referência: data inválida (use AAAA-MM-DD)');
      }
      const beltId = params.get('belt_id');
      const examiner = isExaminer(claims);

      const students = db.students
        .filter((item) => examiner || item.student.owner_id === claims.sub)
        .filter((item) => active === null || item.student.active === (active === 'true'))
        .filter((item) => !beltId || item.student.current_belt_id === beltId)
        .sort((a, b) => nameCollator.compare(a.student.full_name, b.student.full_name))
        .map((item) => ({
          ...toView(db, item, reference),
          // Only in the list (#198): `/students/{id}` answers without it.
          exam_in_progress: examInProgressOf(db, item.student.id),
        }));
      return HttpResponse.json(students);
    }),

    http.post(url('/students'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      return withValidation(async () => {
        const fields = parseStudentFields(db, await readPayload(request));
        const now = new Date().toISOString();
        const item: MockStudent = {
          student: {
            id: crypto.randomUUID(),
            // The owner always comes from the token, never from the body.
            owner_id: claims.sub,
            ...fields,
            created_at: now,
            updated_at: now,
          },
          eligibility: unknownEligibility(),
          examCount: 0,
        };
        db.students.push(item);
        return HttpResponse.json(toView(db, item, todayIso()), { status: 201 });
      });
    }),

    http.get(url('/students/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      const reference = new URL(request.url).searchParams.get('reference_date') || todayIso();
      if (!parseIsoDate(reference)) {
        return badRequest('Data de referência: data inválida (use AAAA-MM-DD)');
      }
      const item = findAccessible(db, params.id, claims);
      if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
      return HttpResponse.json(toView(db, item, reference));
    }),

    http.put(url('/students/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      const item = findAccessible(db, params.id, claims);
      if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
      return withValidation(async () => {
        const fields = parseStudentFields(db, await readPayload(request));
        const before = item.student;
        const changed = graduationChanged(before, fields);
        // RN013: resending the same graduation is fine; changing it is examiner-only.
        if (changed && item.examCount > 0 && !isExaminer(claims)) {
          return errorResponse(403, MSG_GRADUATION_LOCKED);
        }
        item.student = { ...before, ...fields, updated_at: new Date().toISOString() };
        if (changed || fields.birth_date !== before.birth_date) {
          item.eligibility = unknownEligibility();
        }
        return HttpResponse.json(toView(db, item, todayIso()));
      });
    }),

    // RN018: examiners only, before any read (a guardian learns nothing, not even whether the
    // student exists); built from the stored exams, so attendance and decision show at once.
    http.get(url('/students/:id/exams'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const item = db.students.find((candidate) => candidate.student.id === params.id);
      if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
      return HttpResponse.json(studentHistory(db, item.student.id));
    }),

    // RN019: guardians only, before any read (any examiner gets 403, the owner too); someone
    // else's student is the same 404 of `GET /students/{id}` (RN013).
    http.get(url('/students/:id/exam-notices'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (isExaminer(claims)) return errorResponse(403, MSG_GUARDIANS_ONLY);
      const item = findAccessible(db, params.id, claims);
      if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
      return HttpResponse.json(examNotices(db, item));
    }),

    http.delete(url('/students/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      const item = findAccessible(db, params.id, claims);
      if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
      // RN018: exams are never deleted in cascade; the student may be deactivated.
      if (item.examCount > 0) return errorResponse(409, MSG_STUDENT_HAS_EXAMS);
      db.students = db.students.filter((candidate) => candidate !== item);
      return new HttpResponse(null, { status: 204 });
    }),

    http.get(url('/events'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return HttpResponse.json(sortEvents(db.events).map((event) => eventView(db, event)));
    }),

    http.post(url('/events'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      // Like `create_event` (#144): 400 of the body, then 404 or 409 of the profile chosen.
      return withValidation(async () => {
        const created = buildEvent(await readPayload(request));
        const refusal = eventProfileRefusal(db, eventProfileOf(created));
        if (refusal) return refusal;
        db.events.push(created);
        // A new event has no exams: `has_exams` false.
        return HttpResponse.json(eventView(db, created), { status: 201 });
      });
    }),

    http.get(url('/events/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      return HttpResponse.json(eventView(db, event));
    }),

    http.put(url('/events/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const index = db.events.findIndex((candidate) => candidate.id === params.id);
      const existing = db.events[index];
      if (!existing) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      // In the order of `update_event` (`backend/README.md`, "Ordem das recusas do `PUT
      // /events/{id}`"): 404 of the event, 400 of the body, then a change of profile (404 or 409
      // of the new profile, 409 of an event with exams) or the closing (409 with exams in
      // progress). Nothing of the request is saved in a refusal, not even the name or the status.
      return withValidation(async () => {
        const updated = applyEventUpdate(existing, await readPayload(request));
        if (eventProfileOf(updated) !== eventProfileOf(existing)) {
          const refusal = eventProfileRefusal(db, eventProfileOf(updated));
          if (refusal) return refusal;
          // RN016 (#144): the profile is fixed once the event has exams. Without exams there is
          // none in progress either, so a closing in the same request needs no other check.
          if (eventHasExams(db, existing.id)) return errorResponse(409, MSG_EVENT_PROFILE_LOCKED);
        } else if (existing.status === 'OPEN' && updated.status === 'CLOSED') {
          // RN008a/RN016 (#198): an open event is not closed while an exam is in progress there.
          // Renaming a closed event is still accepted.
          const inProgress = db.exams.filter(
            (exam) => exam.event_id === existing.id && exam.status === 'IN_PROGRESS',
          ).length;
          if (inProgress > 0) return errorResponse(409, closingRefusalMessage(inProgress));
        }
        db.events[index] = updated;
        // `has_exams` as the API answers it: none after a change of profile, the event's exams
        // otherwise (read and written at once here).
        return HttpResponse.json(eventView(db, updated));
      });
    }),

    http.delete(url('/events/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const existing = db.events.find((candidate) => candidate.id === params.id);
      if (!existing) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      // RN016: an event with exams is never deleted (the exams keep the history).
      if (eventHasExams(db, existing.id)) return errorResponse(409, MSG_EVENT_HAS_EXAMS);
      db.events = db.events.filter((candidate) => candidate.id !== existing.id);
      return new HttpResponse(null, { status: 204 });
    }),

    // With `include=marked_count` (#211), each exam in progress brings the number of its marks
    // (`null` in the decided ones); any other `include` (empty, repeated, another value) is a
    // 400 before any read. Without it, the list as always.
    http.get(url('/events/:id/exams'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const includes = new URL(request.url).searchParams.getAll('include');
      // The HTTP API joins a repeated parameter with a comma.
      const include = includes.length > 0 ? includes.join(',') : null;
      if (include !== null && include !== INCLUDE_MARKED_COUNT) return badRequest(MSG_INCLUDE);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      const markedCount = (exam: Exam) =>
        exam.status === 'IN_PROGRESS'
          ? db.answers.filter((answer) => answer.exam_id === exam.id).length
          : null;
      const views = db.exams
        .filter((exam) => exam.event_id === event.id)
        .map((exam) =>
          include === null
            ? examView(db, exam)
            : { ...examView(db, exam), marked_count: markedCount(exam) },
        )
        .sort(compareExamViews);
      return HttpResponse.json(views);
    }),

    // RN016 and RN020 (#211), in the order of the table in `backend/README.md` ("Encerrar
    // removendo as presenças pendentes"): the event is closed and the attendance of each student
    // of the list removed, all or nothing, only when the list is exactly the exams in progress.
    // As in the removal of one attendance, the exams and their marks go away at once, and the
    // students are free again (`exam_in_progress` comes from the exams).
    http.post(url('/events/:id/close'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const index = db.events.findIndex((candidate) => candidate.id === params.id);
      const existing = db.events[index];
      if (!existing) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      return withValidation(async () => {
        const payload = await readLimitedPayload(request);
        if (payload === null) return errorResponse(413, MSG_BODY_TOO_LARGE);
        const requested = parseRemovals(payload);
        if (existing.status !== 'OPEN') return errorResponse(409, MSG_EVENT_ALREADY_CLOSED);
        const exams = examsToRemove(db, existing.id, requested);
        if (exams === null) return errorResponse(409, MSG_IN_PROGRESS_LIST_CHANGED);
        const removed = new Set(exams.map((exam) => exam.id));
        db.exams = db.exams.filter((exam) => !removed.has(exam.id));
        db.answers = db.answers.filter((answer) => !removed.has(answer.exam_id));
        for (const exam of exams) {
          const item = db.students.find((candidate) => candidate.student.id === exam.student_id);
          if (item) item.examCount = Math.max(0, item.examCount - 1);
        }
        const closed: MockEvent = { ...existing, status: 'CLOSED', updated_at: utcNowIso() };
        db.events[index] = closed;
        // `has_exams` after the removals: the decided exams stay.
        return HttpResponse.json({ event: eventView(db, closed), removed_count: exams.length });
      });
    }),

    // RN005, in the order of `confirm_attendance` in `handlers/exams.py`.
    http.post(url('/events/:id/exams'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      return withValidation(async () => {
        const studentId = requiredStr(await readPayload(request), 'student_id', 'Aluno', 64);
        const item = db.students.find((candidate) => candidate.student.id === studentId);
        if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
        if (db.exams.some((exam) => exam.event_id === event.id && exam.student_id === studentId)) {
          return errorResponse(409, MSG_ALREADY_CONFIRMED);
        }
        // RN016, then RN005: active and eligible (the mock's fixed eligibility).
        if (event.status !== 'OPEN') return badRequest(MSG_EVENT_CLOSED);
        if (!item.student.active) return badRequest(MSG_STUDENT_INACTIVE);
        const { eligible, kind, target_belt_id: target, reasons } = item.eligibility;
        if (!eligible || !kind || !target) return badRequest(reasons.join('; '));
        // RN005: one exam in progress per student; the one of another event holds the student.
        const held = examInProgressOf(db, studentId);
        if (held) return errorResponse(409, heldElsewhereMessage(held));
        const exam: Exam = {
          id: crypto.randomUUID(),
          event_id: event.id,
          student_id: studentId,
          target_belt_id: target,
          kind,
          status: 'IN_PROGRESS',
          decided_by_id: null,
          decided_at: null,
          notes: null,
          created_by: claims.sub,
          created_at: new Date().toISOString(),
          source_belt_id: item.student.current_belt_id,
          source_belt_since: item.student.current_belt_since,
          source_stripes: item.student.stripes,
        };
        db.exams.push(exam);
        item.examCount += 1;
        return HttpResponse.json(examView(db, exam), { status: 201 });
      });
    }),

    http.get(url('/events/:id/exams/:studentId'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      const exam = db.exams.find(
        (candidate) => candidate.event_id === event.id && candidate.student_id === params.studentId,
      );
      if (!exam) return errorResponse(404, MSG_EXAM_NOT_FOUND);
      return HttpResponse.json(examSheet(db, event, exam));
    }),

    // RN020, in the order of the table in `backend/README.md` ("Remoção de presença"): an
    // attendance confirmed by mistake is undone. The exam and its marks go away at once (the API
    // deletes the marks in the background; nobody reads them after the exam is gone), and the
    // student is free again: `exam_in_progress` comes from the exams, so it turns `null`. An open
    // or a closed event alike (#210): the closed one stays closed, and still takes no attendance.
    http.delete(url('/events/:id/exams/:studentId'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      const exam = db.exams.find(
        (candidate) => candidate.event_id === event.id && candidate.student_id === params.studentId,
      );
      if (!exam) return errorResponse(404, MSG_EXAM_NOT_FOUND);
      if (exam.status !== 'IN_PROGRESS') return errorResponse(409, MSG_EXAM_DECIDED);
      db.exams = db.exams.filter((candidate) => candidate !== exam);
      db.answers = db.answers.filter((answer) => answer.exam_id !== exam.id);
      const item = db.students.find((candidate) => candidate.student.id === exam.student_id);
      if (item) item.examCount = Math.max(0, item.examCount - 1);
      return new HttpResponse(null, { status: 204 });
    }),

    // RN006: mark (replacing any mark) and unmark, with the summary after the write (RN007).
    http.put(url('/events/:id/exams/:studentId/answers/:requirementId'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const context = markingContext(db, params);
      if (context.error) return context.error;
      const { event, exam, requirementId } = context;
      return withValidation(async () => {
        const correct = (await readPayload(request)).correct;
        if (typeof correct !== 'boolean') return badRequest(MSG_INVALID_CORRECT);
        const refusal = markingRefusal(db, event, exam, requirementId);
        if (refusal) return refusal;
        const answer = {
          requirement_id: requirementId,
          correct,
          marked_by: claims.sub,
          marked_at: new Date().toISOString(),
        };
        db.answers = [
          ...db.answers.filter(
            (item) => !(item.exam_id === exam.id && item.requirement_id === requirementId),
          ),
          { exam_id: exam.id, ...answer },
        ];
        return HttpResponse.json({ answer, summary: examSheet(db, event, exam).summary });
      });
    }),

    http.delete(
      url('/events/:id/exams/:studentId/answers/:requirementId'),
      ({ request, params }) => {
        const claims = claimsFrom(request);
        if (!claims) return unauthorized();
        if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
        const context = markingContext(db, params);
        if (context.error) return context.error;
        const { event, exam, requirementId } = context;
        const refusal = markingRefusal(db, event, exam, requirementId);
        if (refusal) return refusal;
        db.answers = db.answers.filter(
          (item) => !(item.exam_id === exam.id && item.requirement_id === requirementId),
        );
        return HttpResponse.json({ answer: null, summary: examSheet(db, event, exam).summary });
      },
    ),

    // RN008 to RN010, in the order of the table in `backend/README.md`.
    http.post(url('/events/:id/exams/:studentId/decision'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (!event) return errorResponse(404, MSG_EVENT_NOT_FOUND);
      const exam = db.exams.find(
        (candidate) => candidate.event_id === event.id && candidate.student_id === params.studentId,
      );
      if (!exam) return errorResponse(404, MSG_EXAM_NOT_FOUND);
      const senseiId = db.settings.sensei_user_id;
      if (!senseiId) return errorResponse(409, MSG_NO_SENSEI);
      if (senseiId !== claims.sub) return errorResponse(403, MSG_SENSEI_ONLY);
      if (exam.status !== 'IN_PROGRESS') return errorResponse(409, MSG_EXAM_DECIDED);
      return withValidation(async () => {
        const payload = await readPayload(request);
        const result = payload.result;
        if (result !== 'APPROVED' && result !== 'FAILED') return badRequest(MSG_INVALID_RESULT);
        const notes = decisionNotes(payload);
        const item = db.students.find((candidate) => candidate.student.id === exam.student_id);
        if (!item) return errorResponse(404, MSG_STUDENT_NOT_FOUND);
        if (!sameGraduation(exam, item.student)) return errorResponse(409, MSG_GRADUATION_CHANGED);
        const now = new Date().toISOString();
        Object.assign(exam, { status: result, decided_by_id: claims.sub, decided_at: now, notes });
        if (result === 'FAILED') {
          return HttpResponse.json({ exam: examView(db, exam), student: null });
        }
        // RN009: a belt exam moves to the target belt; a stripe exam adds one stripe.
        item.student =
          exam.kind === 'BELT'
            ? {
                ...item.student,
                current_belt_id: exam.target_belt_id,
                current_belt_since: event.exam_date,
                stripes: 0,
                updated_at: now,
              }
            : { ...item.student, stripes: item.student.stripes + 1, updated_at: now };
        item.eligibility = unknownEligibility();
        return HttpResponse.json({ exam: examView(db, exam), student: { ...item.student } });
      });
    }),

    // Like `list_requirements` (RN017, #144): the items of one profile (absent or blank: the
    // main one), in the order of the API: 400 of the kind, 404 of the profile, 404 of the belt.
    http.get(url('/requirements'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const params = new URL(request.url).searchParams;
      const kindParam = params.get('kind');
      const kind =
        kindParam === null ? null : REQUIREMENT_KINDS.find((candidate) => candidate === kindParam);
      if (kind === undefined) return badRequest(MSG_KIND_FILTER);
      // Like `find_profile`: absent or blank is the main one; any other id is compared exactly.
      const asked = params.get('profile_id');
      const profileId = asked === null || asked.trim() === '' ? MAIN_PROFILE_ID : asked;
      if (!findProfile(db, profileId)) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      const beltId = params.get('belt_id');
      if (beltId && !db.belts.some((belt) => belt.id === beltId)) {
        return errorResponse(404, MSG_BELT_NOT_FOUND);
      }
      const items = db.requirements.filter(
        (item) =>
          profileOf(item) === profileId &&
          (!beltId || item.belt_id === beltId) &&
          (kind === null || item.kind === kind),
      );
      return HttpResponse.json(sortRequirements(db, items));
    }),

    // Like `create_requirement`: 400 of the body or the profile id, 404 of the profile, 400 of
    // the fields, 403 of the main profile for who is not the master, 409 of a profile copying
    // or being deleted.
    http.post(url('/requirements'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return withValidation(async () => {
        const payload = await readPayload(request);
        const profile = findProfile(db, profileIdField(payload));
        if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
        const beltId = payload.belt_id;
        const known = typeof beltId === 'string' && db.belts.some((belt) => belt.id === beltId);
        const defaultOrder = known ? nextSortOrder(db, beltId, profile.id) : 1;
        const created = buildRequirement(
          payload,
          db.belts,
          crypto.randomUUID(),
          defaultOrder,
          profile.id,
        );
        const refusal = itemWriteRefusal(profile, claims);
        if (refusal) return refusal;
        db.requirements.push(created);
        return HttpResponse.json(created, { status: 201 });
      });
    }),

    // Like `update_requirement`: 404 of the item, 400 of the body (a different `profile_id`
    // included), 404 of its profile when it no longer exists, then the 403 and the 409s of the
    // profile, then the RN017 lock.
    http.put(url('/requirements/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const index = db.requirements.findIndex((item) => item.id === params.id);
      const existing = db.requirements[index];
      if (!existing) return errorResponse(404, MSG_REQUIREMENT_NOT_FOUND);
      return withValidation(async () => {
        const payload = await readPayload(request);
        const profileId = profileOf(existing);
        if (!isBlank(payload.profile_id) && profileIdField(payload) !== profileId) {
          throw new MockValidationError(MSG_PROFILE_LOCKED);
        }
        const updated = buildRequirement(
          payload,
          db.belts,
          existing.id,
          existing.sort_order,
          profileId,
        );
        const profile = findProfile(db, profileId);
        if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
        const refusal = itemWriteRefusal(profile, claims);
        if (refusal) return refusal;
        // RN017: the belt and the kind are locked once an exam has an answer for the item.
        const moved = updated.belt_id !== existing.belt_id || updated.kind !== existing.kind;
        if (moved && hasAnswers(db, existing.id)) {
          throw new MockConflictError(MSG_REQUIREMENT_LOCKED);
        }
        db.requirements[index] = updated;
        return HttpResponse.json(updated);
      });
    }),

    // Like `delete_requirement`: 404 of the item, 404 of its profile when it no longer exists,
    // then the 403 and the 409s of the profile, then the 409 of the answers.
    http.delete(url('/requirements/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const existing = db.requirements.find((item) => item.id === params.id);
      if (!existing) return errorResponse(404, MSG_REQUIREMENT_NOT_FOUND);
      const profile = findProfile(db, profileOf(existing));
      if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      const refusal = itemWriteRefusal(profile, claims);
      if (refusal) return refusal;
      if (hasAnswers(db, existing.id)) return errorResponse(409, MSG_REQUIREMENT_HAS_ANSWERS);
      db.requirements = db.requirements.filter((item) => item.id !== existing.id);
      return new HttpResponse(null, { status: 204 });
    }),

    // Like `list_profiles` (#144): examiners only; the main profile first, then by name.
    http.get(url('/requirement-profiles'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return HttpResponse.json(listProfiles(db));
    }),

    // Like `create_profile` (#144): examiners only (the master too); 400 of the body or of the
    // fields (the name trimmed, up to 60 characters; the source up to 64), then the source, the
    // limit and the name (`planNewProfile`). 202 with the new profile, copying; its copy advances
    // on each read of it, as the others.
    http.post(url('/requirement-profiles'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return withValidation(async () => {
        const payload = await readPayload(request);
        const name = requiredStr(payload, 'name', 'Nome', MAX_PROFILE_NAME);
        const sourceId = optionalStr(
          payload,
          'source_profile_id',
          'Perfil de origem',
          MAX_PROFILE_ID,
        );
        const created = planNewProfile(db, name, sourceId, claims.sub);
        db.requirementProfiles.push(created);
        return HttpResponse.json({ ...created }, { status: 202 });
      });
    }),

    // Like `rename_profile` (#144): examiners only (the master too); 403 for the main one, for
    // everyone; 404 of the profile; 400 of the body or of the name (trimmed, up to 60
    // characters); then `renameProfile` (404, 409 while it is being deleted, 409 of a name
    // another profile has). 200 with the profile; the same name answers 200 and writes nothing.
    http.put(url('/requirement-profiles/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const id = typeof params.id === 'string' ? params.id : '';
      if (id === MAIN_PROFILE_ID) return errorResponse(403, MSG_MAIN_PROFILE_RENAME);
      if (!findProfile(db, id)) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      return withValidation(async () => {
        const payload = await readPayload(request);
        const name = requiredStr(payload, 'name', 'Nome', MAX_PROFILE_NAME);
        const renamed = renameProfile(db, id, name);
        return HttpResponse.json({ ...renamed });
      });
    }),

    // Like `resume_copy` (#144): 404 of the profile, then `check_can_resume`; the resume writes
    // the new sign of life, and the copy goes on (it advances on each read again). 202 with the
    // profile.
    http.post(url('/requirement-profiles/:id/copy'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const id = typeof params.id === 'string' ? params.id : '';
      const profile = findProfile(db, id);
      if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      const refusal = resumeRefusal(profile);
      if (refusal) return refusal;
      profile.copy_stalled = false;
      profile.copy_updated_at = utcNowIso();
      return HttpResponse.json({ ...profile }, { status: 202 });
    }),

    // Like `get_profile`: 404 for an id that is not a profile. A copy or a deletion going on
    // advances one step on each read, as the background function would between two rereads of
    // the screen; the read after the last items of a deletion finds the profile gone (404).
    http.get(url('/requirement-profiles/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const id = typeof params.id === 'string' ? params.id : '';
      const profile = findProfile(db, id);
      if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      advanceCopy(db, profile);
      if (advanceDeletion(db, profile)) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      return HttpResponse.json({ ...profile });
    }),

    // Like `delete_profile` (#144): examiners only (the master too); 404 of an empty or too long
    // id (no read); 403 for the main one, for everyone; 404 of the profile; then, for a profile
    // not being deleted yet, the 409s of `deletionRefusal` (its copy going on, a copy made from
    // it, an event that uses it), and the deletion starts (`startDeletion`): 202 with the profile
    // `DELETING`. Again on a profile being deleted: 202 as it is or, stalled, resumed (a new sign
    // of life, and it advances on each read again).
    http.delete(url('/requirement-profiles/:id'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const id = typeof params.id === 'string' ? params.id : '';
      if (!id || new TextEncoder().encode(id).length > MAX_PATH_ID_BYTES) {
        return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      }
      if (id === MAIN_PROFILE_ID) return errorResponse(403, MSG_MAIN_PROFILE_DELETE);
      const profile = db.requirementProfiles.find((item) => item.id === id);
      if (!profile) return errorResponse(404, MSG_PROFILE_NOT_FOUND);
      if (profile.status === 'DELETING') {
        if (profile.delete_stalled) {
          profile.delete_stalled = false;
          profile.delete_updated_at = utcNowIso();
        }
        return HttpResponse.json({ ...profile }, { status: 202 });
      }
      const refusal = deletionRefusal(db, profile);
      if (refusal) return refusal;
      startDeletion(db, profile);
      return HttpResponse.json({ ...profile }, { status: 202 });
    }),

    http.get(url('/settings'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return HttpResponse.json(settingsView(db));
    }),

    // Like `update_settings`: only the master (groups `master` and `admin`) changes the
    // sensei, who must be an active examiner; anyone else resends the stored one, unchecked.
    http.put(url('/settings'), async ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return withValidation(async () => {
        const fields = parseSettings(await readPayload(request));
        if (isMasterFromGroups(claims['cognito:groups'])) {
          const id = fields.sensei_user_id;
          if (id !== null && !db.examiners.some((examiner) => examiner.id === id)) {
            return badRequest(MSG_SENSEI_NOT_ACTIVE_EXAMINER);
          }
        } else if (fields.sensei_user_id !== db.settings.sensei_user_id) {
          return errorResponse(403, MSG_ONLY_MASTER_CHOOSES_SENSEI);
        }
        const now = utcNowIso();
        db.settings = {
          ...fields,
          created_at: db.settings.created_at ?? now,
          updated_at: now,
        };
        return HttpResponse.json(settingsView(db));
      });
    }),

    // Like `handlers/logos.py`: examiners only (authorization before the slot); an unknown
    // slot is 404. The URL is a data URL of the file instead of a pre-signed S3 URL.
    http.get(url('/settings/logos/:slot'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const slot = logoSlot(params.slot);
      const logo = slot ? db.logos[slot] : undefined;
      if (!slot || !logo) return errorResponse(404, MSG_LOGO_NOT_FOUND);
      const view: LogoView = {
        ...logoMeta(slot, logo),
        url: `data:${logo.content_type};base64,${logo.data}`,
        expires_in: PRESIGNED_URL_SECONDS,
      };
      return HttpResponse.json(view);
    }),

    http.put(url('/settings/logos/:slot'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const slot = logoSlot(params.slot);
      if (!slot) return errorResponse(404, MSG_LOGO_NOT_FOUND);
      return withValidation(async () => {
        const payload = await readLimitedPayload(request);
        if (payload === null) return errorResponse(413, MSG_BODY_TOO_LARGE);
        const image = parseImageUpload(payload);
        const logo: MockLogo = { ...image, updated_at: utcNowIso(), updated_by: claims.sub };
        db.logos[slot] = logo;
        return HttpResponse.json(logoMeta(slot, logo));
      });
    }),

    http.delete(url('/settings/logos/:slot'), ({ request, params }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      const slot = logoSlot(params.slot);
      if (!slot) return errorResponse(404, MSG_LOGO_NOT_FOUND);
      // A slot without a logo is 204 too.
      db.logos = Object.fromEntries(Object.entries(db.logos).filter(([key]) => key !== slot));
      return new HttpResponse(null, { status: 204 });
    }),

    http.get(url('/examiners'), ({ request }) => {
      const claims = claimsFrom(request);
      if (!claims) return unauthorized();
      if (!isExaminer(claims)) return errorResponse(403, MSG_EXAMINERS_ONLY);
      return HttpResponse.json(db.examiners);
    }),
  ];
}
