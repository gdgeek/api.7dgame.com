// These rules apply when accepting a new password. Verification of existing
// credentials remains independent of current account identifiers.
const weak = new Set([
  'password123', 'password123!', 'Admin123456!', 'Qwerty123!', 'Qwerty123456!',
  'Abc123456789!', 'Welcome12345!', 'Changeme1234!', 'Letmein12345!', 'Master123456!',
  'Dragon123456!', 'Monkey123456!', 'Shadow123456!', 'Sunshine12345', 'Princess1234!',
  'Football1234!', 'Charlie12345!', 'Password1234!', 'Passw0rd1234!', 'Iloveyou1234!',
  'Trustno12345!', '123456789Aa!', 'Abcdef123456!', 'Qwerty!@#$12', 'Admin!@#$1234',
  'P@ssw0rd1234', 'P@$$w0rd1234', 'Test12345678!', 'Hello1234567!',
].map(x => x.toLowerCase()))

export function passwordErrors(value, { username, email, newEmail } = {}) {
  const errors = []
  const password = typeof value === 'string' ? value : ''
  const length = [...password].length
  const lower = password.toLowerCase()
  if (length < 8) errors.push('密码长度不能少于 8 个字符')
  if (length > 64) errors.push('密码长度不能超过 64 个字符')
  if (password.includes('\0') || [/[A-Z]/, /[a-z]/, /\d/, /[\W_]/].filter(re => re.test(password)).length < 3) {
    errors.push('密码必须在大写字母、小写字母、数字、特殊字符中至少包含 3 类')
  }
  if (weak.has(lower)) errors.push('该密码过于常见，请选择更安全的密码')
  if ([username, email, newEmail].some(id => {
    const full = String(id ?? '').trim().toLowerCase()
    return [full, full.split('@')[0]].some(part => [...part].length >= 3 && lower.includes(part))
  })) errors.push('密码不能包含用户名或邮箱信息')
  return errors
}
