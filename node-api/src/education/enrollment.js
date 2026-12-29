export const enrollmentWrite = Object.freeze({ isolation:'READ COMMITTED' })
export const isEnrollment = type => type === 'edu-student' || type === 'edu-teacher'

// All writers lock the class before the account. A student belongs to one
// class, so serialize by account. Teacher uniqueness is scoped to the class,
// including on old schemas without a composite unique index.
export async function validateEnrollment(db, type, fields, existing, errors, invalid) {
  const student = type === 'edu-student'
  const classId = fields.class_id ?? existing?.class_id
  const userId = fields.user_id ?? existing?.user_id
  const valid = field => !errors.some(error => error.field === field)
  const lock = exclusive => exclusive ? ' FOR UPDATE' : ' LOCK IN SHARE MODE'
  if (valid('class_id') && !await db.one('SELECT id FROM edu_class WHERE id=?' + lock(!student), [classId])) {
    invalid('class_id','是无效的。')
  }
  if (valid('user_id') && !await db.one('SELECT id FROM user WHERE id=?' + lock(student), [userId])) {
    invalid('user_id','是无效的。')
  }

  // READ COMMITTED sees the winner after waiting on the parent. A locking
  // read here would also wait on a membership being moved by another writer.
  const except = existing?.id ?? 0
  if (student && valid('user_id')) {
    if (await db.one('SELECT id FROM edu_student WHERE user_id=? AND id<>?', [userId,except])) {
      errors.push({ field:'user_id', message:'This student is already in a class' })
    }
  } else if (!student && !errors.length) {
    if (await db.one('SELECT id FROM edu_teacher WHERE class_id=? AND user_id=? AND id<>? LIMIT 1', [classId,userId,except])) {
      errors.push({ field:'user_id', message:'This teacher is already in this class' })
    }
  }
}
