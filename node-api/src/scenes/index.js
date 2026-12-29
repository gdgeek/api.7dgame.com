import { localization } from './localization.js'
import { list } from './listing.js'
import { changeProperty, changeTag, properties, spaceBinding } from './bindings.js'
import { create, createOperation, operation, remove, write } from './writes.js'
import { publication } from './publication.js'
import { task } from './tasks.js'

export const routes = {
  'v1/tags/index': ctx => list(ctx, 'tags'),
  'v1/verse-tags/create': ctx => changeTag(ctx, true, true),
  'v1/verse-tags/remove': ctx => changeTag(ctx, false, true),
  'v1/verse/add-tag': ctx => changeTag(ctx, true),
  'v1/verse/remove-tag': ctx => changeTag(ctx, false),
  'v1/verse/take-photo': ctx => write(ctx, 'verse', 'publish'),
  'v1/verse-space/index': ctx => list(ctx, 'verse_space')
}

for (const type of ['verse', 'meta']) {
  const prefix = 'v1/' + type + '/'
  routes[prefix + 'index'] = ctx => list(ctx, type)
  routes[prefix + 'view'] = ctx => list(ctx, type, 'view')
  routes[prefix + 'create'] = ctx => create(ctx, type)
  routes[prefix + 'delete'] = ctx => remove(ctx, type)
  routes[prefix + 'update'] = ctx => write(ctx, type, 'save')
  routes[prefix + 'update-code'] = ctx => write(ctx, type, 'save_code')
  routes[prefix + 'operation'] = ctx => operation(ctx, type)
  routes[prefix + 'create-operation'] = ctx => createOperation(ctx, type)
}

for (const action of ['public', 'organization', 'organization-scene', 'all', 'all-scene', 'by-property', 'by-property-scene']) {
  routes['v1/verse/' + action] = ctx => list(ctx, 'verse', action)
}
for (const action of ['properties', 'property-options', 'global-property-options', 'property-usage']) {
  routes['v1/verse/' + action] = ctx => properties(ctx, action)
}
for (const action of ['add-property', 'remove-property', 'delete-property-globally']) {
  routes['v1/verse/' + action] = ctx => changeProperty(ctx, action)
}
for (const action of ['publication', 'publication-version', 'publications']) {
  routes['v1/verse/' + action] = ctx => publication(ctx, action)
}
for (const action of ['view', 'create', 'delete', 'update']) {
  routes['v1/verse-space/' + action] = ctx => spaceBinding(ctx, action)
}
for (const action of ['index', 'view', 'create', 'claim', 'checkpoint']) {
  routes['v1/authoring-task/' + action] = ctx => task(ctx, action)
}
for (const action of ['bindings', 'create-bindings', 'delete-binding']) {
  routes['v1/plugin-ar-slam-localization/' + action] = ctx => localization(ctx, action)
}
