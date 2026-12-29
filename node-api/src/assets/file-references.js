// All baseline references block explicit file deletion and automatic cleanup.
// Only the marked optional pictures need the legacy ON DELETE CASCADE repair.
// Space already clears file_id and image_id. Required attachments stay intact.
export const fileReferences = Object.freeze([
  ['resource', 'file_id'], ['resource', 'image_id', true],
  ['space', 'file_id'], ['space', 'image_id'], ['space', 'mesh_id'],
  ['user_info', 'avatar_id', true], ['verse', 'image_id', true], ['meta', 'image_id', true],
  ['phototype', 'image_id', true], ['group', 'image_id', true],
  ['edu_class', 'image_id', true], ['edu_school', 'image_id', true],
].map(([table, column, legacyPreview = false]) => Object.freeze({ table, column, legacyPreview })))
