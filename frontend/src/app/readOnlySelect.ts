/**
 * A select shown disabled because its value may not change here, with the reason written next to
 * it (skill `tomiyama-design`, `components.md`: "campo que só outro perfil altera" and "ação
 * indisponível com o motivo"): the sensei of the Academy for an examiner who is not the admin
 * master (§ 6.6), the requirement profile of an event with exams (§ 6.5). Mantine fades a
 * disabled field; this keeps its value readable (§ 6.7: 4.5:1 on text).
 */
export const READ_ONLY_SELECT_STYLES = {
  input: { opacity: 1, color: 'var(--mantine-color-text)' },
} as const;
