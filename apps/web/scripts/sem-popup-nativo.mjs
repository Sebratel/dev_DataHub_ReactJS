// Barra alert/confirm/prompt do navegador no front. Eles saem com o nome do
// domínio ("Uma página incorporada em … diz"), sem o tema da plataforma, sem
// texto de apoio e travando a aba. Use useConfirm/usePrompt de
// components/Dialogs.tsx (ou um diálogo próprio, quando o formulário pedir).
//
//   node scripts/sem-popup-nativo.mjs   (roda no job "web" do CI)
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const raiz = fileURLToPath(new URL('../src/', import.meta.url))
// window.alert( / globalThis.confirm( / alert( solto — mas não .confirm( de
// um objeto (o useConfirm devolve uma função chamada confirm, sem ponto).
const NATIVO = /\b(?:window|globalThis|self)\s*\.\s*(alert|confirm|prompt)\s*\(|(?<![.\w])alert\s*\(/g

const achados = []
const varre = (dir) => {
  for (const nome of readdirSync(dir)) {
    const p = join(dir, nome)
    if (statSync(p).isDirectory()) { varre(p); continue }
    if (!/\.(tsx?|jsx?)$/.test(nome)) continue
    readFileSync(p, 'utf8').split('\n').forEach((linha, i) => {
      const codigo = linha.replace(/\/\/.*$/, '')
      for (const m of codigo.matchAll(NATIVO)) achados.push(`${relative(raiz, p)}:${i + 1}  ${m[0]}`)
    })
  }
}
varre(raiz)
if (achados.length) {
  console.error('Popup nativo do navegador no front (use useConfirm/usePrompt de components/Dialogs.tsx):')
  for (const a of achados) console.error('  ' + a)
  process.exit(1)
}
console.log('Nenhum alert/confirm/prompt nativo.')
