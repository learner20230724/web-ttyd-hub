// A page belongs to one Hub for its entire lifetime. Only the device list and
// static assets come from the gateway; every session URL and cache uses basePath.
export const gatewayPath = (import.meta.env?.BASE_URL || '/').replace(/\/$/, '')
const pathname = globalThis.location?.pathname || '/'
const route = pathname.startsWith(gatewayPath + '/') ? pathname.slice(gatewayPath.length) : pathname
export const remotePage = /^\/devices(?:\/|$)/.test(route)
export const deviceId = route.match(/^\/devices\/([A-Za-z][A-Za-z0-9_-]{0,63})\/?$/)?.[1]
export const devicePath = id => gatewayPath + '/devices/' + encodeURIComponent(id)
export const basePath = remotePage ? devicePath(deviceId || '_invalid_') : gatewayPath
export const hubUrl = path => basePath + path
