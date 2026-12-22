const fs = require('fs/promises');
const path = require('path');

const dirs = [
  'profiles',
  'src/profiles/serafort',
  'src/profiles/godlion',
  'src/core/improvement'
];

async function processDirectory(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await processDirectory(fullPath);
    } else if (entry.isFile() && fullPath.split(path.sep).join('/').includes('/agents/') && fullPath.endsWith('.md')) {
      await processFile(fullPath);
    }
  }
}

async function processFile(filePath) {
  let content = await fs.readFile(filePath, 'utf8');
  if (content.includes('tools:') && !content.includes('a2a_discover')) {
    // find the tools section and append the tools
    content = content.replace(/tools:\n/, 'tools:\n  - a2a_discover\n  - a2a_negotiate\n  - a2a_delegate\n');
    await fs.writeFile(filePath, content, 'utf8');
    console.log(`Updated ${filePath}`);
  }
}

async function main() {
  for (const dir of dirs) {
    const rootPath = path.join(__dirname, '..', dir);
    await processDirectory(rootPath);
  }
}

main().catch(console.error);
