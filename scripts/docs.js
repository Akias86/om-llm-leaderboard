import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createMarkdownFromOpenApi } from '@scalar/openapi-to-markdown'
import spec from '../docs/openapi.json' with { type: 'json' }

const source = new URL('../docs/', import.meta.url)
const output = new URL('../public/', import.meta.url)
const scalar = new URL('../', import.meta.resolve('@scalar/api-reference'))
const read = (base, file) => readFileSync(new URL(file, base), 'utf8')
const write = (file, content) => writeFileSync(new URL(file, output), content)

const reference = await createMarkdownFromOpenApi(spec)
mkdirSync(output, { recursive: true })
for (const file of ['_redirects', 'docs.html', 'mark.svg', 'openapi.json', 'llms.txt'])
  copyFileSync(new URL(file, source), new URL(file, output))

// Ship a self-contained client, with no external CDN or source maps.
const client = read(scalar, 'dist/browser/standalone.js').replace(/\/\/# sourceMappingURL=.*$/, '')
write('scalar.js', client)
write('scalar-notices.txt', read(scalar, 'LICENSE') + '\n' + read(scalar, 'THIRD_PARTY_NOTICES'))
write('llms-full.txt', read(source, 'llms.txt') + '\n---\n\n' + reference.trim() + '\n')
