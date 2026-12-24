import { buildLenses } from '@morpho-org/viem-dlc/solidity/build';
import { readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

const solidityNames = (dir: string) =>
  readdirSync(new URL(dir, root), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sol'))
    .map((entry) => entry.name.slice(0, -'.sol'.length))
    .toSorted();

const interfaces = solidityNames('solidity/interfaces/');
for (const name of interfaces) {
  if (!name.startsWith('I')) {
    throw new Error(`[contracts] ${name}.sol: interface filenames must start with "I".`);
  }
}

writeFileSync(
  new URL('src/contracts.ts', root),
  `import { contract } from '@morpho-org/viem-dlc/solidity';

${interfaces
  .map((name) => `export const ${name} = contract('../solidity/interfaces/${name}.sol');`)
  .join('\n')}
`,
);

writeFileSync(
  new URL('src/abis.ts', root),
  `import { ${interfaces.join(', ')} } from '../generated/index.js';

${interfaces.map((name) => `export const ${name.slice(1)}Abi = ${name}.abi;`).join('\n')}
`,
);

await buildLenses({
  include: [fileURLToPath(new URL('src/contracts.ts', root))],
  outDir: fileURLToPath(new URL('generated/', root)),
  evmVersion: 'osaka',
});
console.log(`[contracts] built ${interfaces.length} interfaces`);
