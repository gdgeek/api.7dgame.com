import { application } from './app.js'
import { connect } from './database.js'
import { codeSettings } from './identity/codes.js'
import { sharedWriteConfigErrors } from './identity/provider.js'

const env = process.env
// Reject incompatible login-code settings before opening the API port.
codeSettings(env)
const configErrors = sharedWriteConfigErrors(env)
if (configErrors.length) throw new Error('Invalid Identity configuration: ' + configErrors.join(', '))
const services = connect(env)
const server = application({ env, ...services })
server.listen(Number(env.PORT || 8080), env.HOST || '127.0.0.1', () => {
  console.log('XRUGC API listening on port ' + server.address().port)
})
// Some existing containers carry over SIGWINCH as their stop signal.
// A terminal resize must never stop the standalone development server.
const signals = process.pid === 1 ? ['SIGINT', 'SIGTERM', 'SIGWINCH'] : ['SIGINT', 'SIGTERM']
for (const signal of signals) {
  process.once(signal, () => {
    server.close(async () => { await services.close() })
    setTimeout(() => server.closeAllConnections(), 30000).unref()
  })
}
