import { installSaveManager } from './save-manager.mjs';
import { siteConfig } from './site-config.mjs';
import { availableGameLanguages } from './game-language.mjs';
import { savedLanguage, setPageLanguage } from './launcher-text.mjs';
import { installLanguagePicker } from './language-picker.mjs';
import { normalizeManifest } from './remote-pak.mjs';
import { installGameSession } from './game-session.mjs';

const byId = id => document.getElementById(id);
const canvas = byId('canvas'), stage = byId('stage'), launcher = byId('launcher');
const progress = byId('startup-progress'), meter = byId('startup-meter'), byteLabel = byId('startup-bytes');
const phaseLabel = byId('startup-phase');
function showStartupPhase(phase, loaded, total) {
    progress.hidden = false;
    if (phaseLabel.textContent !== copy[phase]) phaseLabel.textContent = copy[phase];
    progress.toggleAttribute('data-indeterminate', !total);
    byteLabel.hidden = !total;
    if (!total) {
        meter.removeAttribute('aria-valuenow');
        meter.removeAttribute('aria-valuetext');
        meter.style.removeProperty('--startup-value');
        delete meter.dataset.loaded;
        delete meter.dataset.total;
        byteLabel.textContent = '';
        return;
    }
    const percentage = Math.floor(Math.min(loaded / total, 1) * 100);
    const locale = document.documentElement.lang;
    const formatPercent = new Intl.NumberFormat(locale, {style:'percent'});
    const formatBytes = new Intl.NumberFormat(locale, {minimumFractionDigits:1, maximumFractionDigits:1});
    const mebibytes = bytes => formatBytes.format(bytes / 1048576);
    const label = `${formatPercent.format(percentage / 100)} · ${mebibytes(loaded)} / ${mebibytes(total)} MiB`;
    meter.style.setProperty('--startup-value', percentage + '%');
    meter.setAttribute('aria-valuenow', percentage);
    meter.setAttribute('aria-valuetext', label);
    meter.dataset.loaded = loaded;
    meter.dataset.total = total;
    byteLabel.textContent = label;
}
let noticeTimer;
function status(message) {
    clearTimeout(noticeTimer);
    byId('status').textContent = stage.hidden ? '' : message;
    const launchNotice = byId('launch-notice');
    launchNotice.textContent = stage.hidden ? message : '';
    launchNotice.toggleAttribute('data-error', !!launchNotice.textContent);
}
function windowNotice(message) {
    status(message);
    noticeTimer = setTimeout(() => status(''), 4500);
}
const pageUrl = new URL(location.href);
const localDevelopment = ['localhost', '127.0.0.1', '[::1]'].includes(pageUrl.hostname);
if (!localDevelopment && pageUrl.searchParams.has('manifest')) {
    pageUrl.searchParams.delete('manifest');
    history.replaceState(history.state, '', pageUrl);
}
const manifestUrl = (localDevelopment && pageUrl.searchParams.get('manifest')) || '/assets/manifest.json';
const language = byId('language');
const startButton = byId('start-game');
let catalog, checkingCatalog = false;
let copy = setPageLanguage(savedLanguage());
let cloudAuto, installCloudSaveUI;
if (siteConfig.cloudSave === true) {
    try {
        const [automatic, ui] = await Promise.all([import('./cloud-save-auto.mjs'), import('./cloud-save-ui.mjs')]);
        cloudAuto = automatic.createAutomaticCloudSync();
        installCloudSaveUI = ui.installCloudSaveUI;
    } catch (error) {
        console.warn('WA2 cloud save modules unavailable', error);
    }
}
installSaveManager(() => copy, { cloudAuto, installCloudSaveUI });
cloudAuto?.start();
let buttonLabel = 'loading';
function setButtonLabel(key) {
    buttonLabel = key;
    startButton.dataset.label = key;
    byId('start-label').textContent = copy[key];
}
setButtonLabel('loading');

const languagePicker = installLanguagePicker(language, byId('language-list'), byId('language-value'), tag => {
    copy = setPageLanguage(tag);
    setButtonLabel(buttonLabel);
    if (!needsReload) status('');
    try { localStorage.setItem('wa2-language', tag); } catch { /* Optional preference. */ }
});

async function checkCatalog() {
    if (checkingCatalog) return;
    checkingCatalog = true;
    languagePicker.close();
    language.disabled = true;
    startButton.disabled = true;
    setButtonLabel('loading');
    status('');
    showStartupPhase('manifestPhase');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
        const url = new URL(manifestUrl, document.baseURI);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
            throw new Error(copy.manifestUrl);
        const response = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const manifest = normalizeManifest(await response.json(), response.url);
        const tags = availableGameLanguages(manifest);
        if (!tags.length) throw new Error(copy.noPacks);
        languagePicker.setOptions(tags, savedLanguage(tags));
        copy = setPageLanguage(language.value);
        catalog = manifest;
        setButtonLabel('start');
    } catch (error) {
        status(controller.signal.aborted ? copy.timeout : copy.catalogError + ' ' + error.message);
        setButtonLabel('checkAgain');
    } finally {
        clearTimeout(timer);
        checkingCatalog = false;
        progress.hidden = true;
        startButton.disabled = false;
    }
}

let starting = false, needsReload = false;
const startSession = installGameSession({
    canvas, stage, getCopy: () => copy, status, windowNotice, showStartupPhase, setButtonLabel,
    hideStartupPhase: () => { progress.hidden = true; },
    onRetry: () => { starting = false; },
    onReloadRequired: () => { needsReload = true; },
    localDevelopment, startupProfile: siteConfig.startup, cloudAuto
});
launcher.addEventListener('submit', async event => {
    event.preventDefault();
    if (needsReload) return location.reload();
    if (!catalog) return checkCatalog();
    if (starting) return;
    starting = true;
    cloudAuto?.gameStarting();
    languagePicker.close();
    byId('settings').disabled = true;
    status('');
    await startSession(catalog, language.value);
});

// Fetch only the catalog before a user gesture. Audio and the game still start on submit.
void checkCatalog();
