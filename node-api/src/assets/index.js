import { campusRoutes } from './campus.js'
import { cloudRoutes } from './cloud.js'
import { crudRoutes } from './crud.js'
import { packageRoutes } from './packages.js'
import { storageRoutes } from './storage.js'
import { subtitleRoutes } from './subtitles.js'

export const routes = {
  ...campusRoutes,
  ...cloudRoutes,
  ...crudRoutes,
  ...packageRoutes,
  ...storageRoutes,
  ...subtitleRoutes
}
