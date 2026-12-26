import {readFile} from 'node:fs/promises'

// Fixed, read-only package resources. Never resolve an arbitrary request path.
export function readPanelAsset(name) {
  if (!['index.html','panel.css','panel.mjs'].includes(name)) throw Error('Unknown panel asset')
  return readFile(new URL('../web/'+name,import.meta.url),'utf8')
}
