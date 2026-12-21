import { application } from './app.js'
import { connect } from './database.js'
import { codeSettings } from './identity/codes.js'
import { sharedWriteConfigErrors } from './identity/provider.js'

const env = process.env
// Yii constructs LoginCodeSettings while loading the API configuration.
codeSettings(env)
const configErrors = sharedWriteConfigErrors(env)
if (configErrors.length) throw new Error('Invalid Identity configuration: ' + configErrors.join(', '))
const services = connect(env)
const server = application({ env, ...services })
server.listen(Number(env.PORT || 8080), env.HOST || '127.0.0.1', () => {
  console.log('XRUGC API listening on port ' + server.address().port)
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(async () => { await services.close() })
    setTimeout(() => server.closeAllConnections(), 30000).unref()
  })
}
