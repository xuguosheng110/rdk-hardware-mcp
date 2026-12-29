import { build } from 'esbuild-wasm'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
const outfile = 'dist/rdk-hardware-mcp.mjs'
await build({
  entryPoints: ['src/main.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile,
  loader: { '.py': 'text' },
  banner: {
    js: '#!/usr/bin/env node\nimport {createRequire} from "node:module";const require=createRequire(import.meta.url);',
  },
  plugins: [
    {
      name: 'js-only',
      setup(ctx) {
        ctx.onLoad({ filter: /ssh2[\\/]package\.json$/ }, ({ path }) => {
          const { version } = JSON.parse(readFileSync(path, 'utf8'))
          return { contents: JSON.stringify({ version }), loader: 'json' }
        })
        // Replace ssh2's static Ed25519 feature-test fixture with a disposable in-memory key.
        ctx.onLoad({ filter: /ssh2[\\/]lib[\\/]protocol[\\/]constants\.js$/ }, ({ path }) => {
          const code = readFileSync(path, 'utf8')
          const contents = code.replace(
            /const key =\s+[^;]+;\s+const data = Buffer\.from\('a'\);/,
            "const key = crypto.generateKeyPairSync('ed25519').privateKey; const data = Buffer.from('a');",
          )
          if (contents === code) throw Error('Review changed SSH capability probe')
          return { contents }
        })
        ctx.onResolve({ filter: /cpu-features|\.node$/ }, () => ({
          path: 'optional',
          namespace: 'absent',
        }))
        ctx.onLoad({ filter: /.*/, namespace: 'absent' }, () => ({
          contents: 'throw Error("Optional native module disabled")',
        }))
      },
    },
  ],
})
writeFileSync(outfile, readFileSync(outfile, 'utf8').replace(/[ \t]+$/gm, ''))
chmodSync(outfile, 0o755)
