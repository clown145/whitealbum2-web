import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const inventory = JSON.parse(await readFile(join(root, 'config/web-site-assets.json'), 'utf8'));
const release = JSON.parse(await readFile(join(root, 'config/web-release.json'), 'utf8'));
export const webVersion = release.name;

const host = join(root, 'hosts/web-game');
const adapters = join(root, 'platform/web');
const marker = '.wa2-stage';
const mime = new Map([
    ['.html', 'text/html; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
    ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json'],
    ['.webmanifest', 'application/manifest+json'], ['.wasm', 'application/wasm'],
    ['.webp', 'image/webp'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'],
]);

export function webContentType(name) {
    if (name === inventory.startupIndex) return mime.get('.json');
    if (/^startup\/[0-9a-f]{64}\.bin(?:\.gz)?$/.test(name)) return 'application/octet-stream';
    if (/^[a-zA-Z0-9_.-]+$/.test(name)) return mime.get(extname(name));
}

async function stageShell(output, { siteConfig, titleArt } = {}) {
    if (!/^[0-9][a-zA-Z0-9.+-]*$/.test(webVersion)) throw new Error('Invalid browser host version');
    await mkdir(output, { recursive: true });
    for (const asset of inventory.host) {
        const destination = join(output, asset);
        if (asset === 'index.html') {
            const template = await readFile(join(host, asset), 'utf8');
            const html = template.replaceAll('@version@', webVersion)
                .replace('@titleBackgroundSource@', titleArt ? 'src="./title-background.webp"' : '')
                .replace('@titleLogoSource@', titleArt ? 'src="./title-logo.webp"' : '');
            await writeFile(destination, html);
        } else {
            const source = asset === 'site-config.mjs' && siteConfig ? siteConfig : join(host, asset);
            await copyFile(source, destination);
        }
    }
    for (const asset of inventory.platform) await copyFile(join(adapters, asset), join(output, asset));
    await copyFile(join(root, 'hosts/web-worker/_headers'), join(output, '_headers'));
}

async function stageFixture(output) {
    const { fixtureArtwork } = await import('../tests/fixtures/web-game/assets.mjs');
    await copyFile(join(root, 'tests/fixtures/web-game/runtime.mjs'), join(output, inventory.runtime[0]));
    for (const asset of inventory.title) await writeFile(join(output, asset), fixtureArtwork[asset]);
}

function buildPrivateAsset(script, resources, output, extra = []) {
    execFileSync('python3', [join(root, 'scripts', script), '--resources', resources, '--output', output, ...extra],
        { stdio: 'inherit' });
}

async function stageDeploy(output, { wasmDir, titleResources, startupResources, startupProfile }) {
    const { siteConfig } = await import(pathToFileURL(join(output, 'site-config.mjs')).href);
    if (typeof siteConfig?.cloudSave !== 'boolean' || !Object.hasOwn(siteConfig, 'startup'))
        throw new Error('Expected siteConfig with a boolean cloudSave and startup profile or null');
    if (Boolean(startupResources) !== (siteConfig.startup !== null))
        throw new Error('Deploy a startup profile and its verified resources together');
    if (startupResources) {
        const { createStartupBundleLoader } = await import('../platform/web/startup-bundles.mjs');
        createStartupBundleLoader({ profile: siteConfig.startup });
    }

    const publish = [...inventory.host, ...inventory.platform, ...inventory.runtime];
    for (const asset of inventory.runtime) {
        await copyFile(join(wasmDir, asset), join(output, asset), constants.COPYFILE_EXCL);
    }
    if (titleResources) {
        buildPrivateAsset('build_web_title_art.py', titleResources, output);
        publish.push(...inventory.title);
    }
    if (startupResources) {
        const indexPath = join(output, inventory.startupIndex);
        const profileArgs = startupProfile ? ['--profile', startupProfile] : [];
        buildPrivateAsset('build_web_startup.py', startupResources, dirname(indexPath), profileArgs);
        const bytes = await readFile(indexPath);
        const index = JSON.parse(bytes);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (siteConfig.startup.indexHash !== digest || siteConfig.startup.assetRevision !== index.assetRevision ||
                siteConfig.startup.manifestRevision !== index.manifestRevision)
            throw new Error('Generated startup index does not match site-config.mjs');
        const folder = dirname(inventory.startupIndex);
        publish.push(folder + '/', inventory.startupIndex);
        const bundleFiles = new Set(index.bundles.map(({ sha256, encoding }) =>
            `${folder}/${sha256}${encoding === 'gzip' ? '.bin.gz' : '.bin'}`));
        for (const file of bundleFiles) publish.push(file);
    }
    await writeFile(join(output, '.assetsignore'), ['*', ...publish.map(asset => `!${asset}`), ''].join('\n'));
}

async function existingStage(output, mode) {
    const info = await lstat(output).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return false;
    if (!info.isDirectory()) throw new Error(`Expected a staging directory: ${output}`);
    if ((await readdir(output)).length && await readFile(join(output, marker), 'utf8').catch(() => '') !== `${mode}\n`)
        throw new Error(`Choose an empty directory or an existing ${mode} stage: ${output}`);
    return true;
}

export async function stageWebSite(mode, options) {
    if (!['shell', 'fixture', 'deploy'].includes(mode) || !options.output)
        throw new Error('Expected shell, fixture or deploy mode and an --output directory');
    const inputs = [options.wasmDir, options.siteConfig, options.titleResources, options.startupResources,
        options.startupProfile].filter(Boolean);
    if (mode !== 'deploy' && inputs.length)
        throw new Error('Wasm and private asset options are available only in deploy mode');
    if (mode === 'deploy' && !options.wasmDir) throw new Error('Deploy mode requires --wasm-dir');
    if (options.startupProfile && !options.startupResources) throw new Error('--startup-profile requires --startup-resources');
    const output = resolve(options.output);
    if ([host, adapters].some(source => output === source || output.startsWith(source + sep)))
        throw new Error('Stage outside the browser source directories');
    if (mode === 'shell') return stageShell(output);

    await mkdir(dirname(output), { recursive: true });
    const outputParent = await realpath(dirname(output));
    const destination = join(outputParent, basename(output));
    for (const input of inputs) {
        const source = await realpath(input);
        if (source === destination || source.startsWith(destination + sep))
            throw new Error('Deploy inputs must be outside the output directory');
    }
    const lock = destination + '.wa2-stage-lock';
    await mkdir(lock);
    let work;
    let preservePrevious = false;
    try {
        const replacing = await existingStage(destination, mode);
        work = await mkdtemp(join(outputParent, '.wa2-stage-'));
        const staged = join(work, 'site');
        const previous = join(work, 'previous');
        await stageShell(staged, {
            siteConfig: options.siteConfig,
            titleArt: mode === 'fixture' || !!options.titleResources,
        });
        if (mode === 'fixture') await stageFixture(staged);
        else await stageDeploy(staged, options);
        await writeFile(join(staged, marker), `${mode}\n`);
        if (replacing) await rename(destination, previous);
        try {
            await rename(staged, destination);
        } catch (error) {
            if (replacing) {
                preservePrevious = true;
                await rename(previous, destination);
                preservePrevious = false;
            }
            throw error;
        }
    } finally {
        if (work && !preservePrevious) await rm(work, { recursive: true, force: true });
        await rm(lock, { recursive: true, force: true });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const { positionals, values } = parseArgs({
            allowPositionals: true,
            options: {
                output: { type: 'string' },
                'wasm-dir': { type: 'string' },
                'site-config': { type: 'string' },
                'title-resources': { type: 'string' },
                'startup-resources': { type: 'string' },
                'startup-profile': { type: 'string' },
            },
        });
        if (positionals.length !== 1) throw new Error('Usage: stage_web_site.mjs shell|fixture|deploy --output DIR');
        const [mode] = positionals;
        await stageWebSite(mode, {
            output: values.output, wasmDir: values['wasm-dir'], siteConfig: values['site-config'],
            titleResources: values['title-resources'], startupResources: values['startup-resources'],
            startupProfile: values['startup-profile'],
        });
        console.log(`Web ${mode} staged at ${resolve(values.output)}`);
    } catch (error) {
        console.error(`Unable to stage Web assets: ${error.message}`);
        process.exitCode = 1;
    }
}
