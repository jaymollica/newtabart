// Settings page: appearance and art sources.
// Shared helpers (browserAPI, dark mode, showStatus) live in pages-common.js.

const defaultSettings = {
    enableWhitney: true,
    enableAIC: true,
    enableCleveland: true,
    enableMet: true,
    enableWikimedia: false,
    darkMode: 'auto', // 'off', 'on', or 'auto'
    highlightsOnly: false,
    publicDomainOnly: false,
    historyLimit: 10
};

const checkboxes = [
    document.getElementById('enableWhitney'),
    document.getElementById('enableAIC'),
    document.getElementById('enableCleveland'),
    document.getElementById('enableMet'),
    document.getElementById('enableWikimedia')
];

// Load saved settings
browserAPI.storage.local.get(defaultSettings, (result) => {
    document.getElementById('enableWhitney').checked = result.enableWhitney;
    document.getElementById('enableAIC').checked = result.enableAIC;
    document.getElementById('enableCleveland').checked = result.enableCleveland;
    document.getElementById('enableMet').checked = result.enableMet;
    document.getElementById('enableWikimedia').checked = result.enableWikimedia;

    const darkMode = result.darkMode || 'auto';
    document.getElementById('darkModeOff').checked = (darkMode === 'off');
    document.getElementById('darkModeOn').checked = (darkMode === 'on');
    document.getElementById('darkModeAuto').checked = (darkMode === 'auto');

    document.getElementById('highlightsOnly').checked = !!result.highlightsOnly;
    document.getElementById('publicDomainOnly').checked = !!result.publicDomainOnly;
    document.getElementById('historyLimit').value = String(result.historyLimit || 10);
});

document.getElementById('highlightsOnly').addEventListener('change', saveSettings);
document.getElementById('publicDomainOnly').addEventListener('change', saveSettings);
document.getElementById('historyLimit').addEventListener('change', saveSettings);

initDarkMode();

// Save settings when any source toggle changes
checkboxes.forEach(checkbox => {
    checkbox.addEventListener('change', () => {
        const anyEnabled = checkboxes.some(cb => cb.checked);
        if (!anyEnabled) {
            // Prevent disabling all sources
            checkbox.checked = true;
            showStatus('warning', 3000);
            return;
        }
        saveSettings();
    });
});

// Dark mode radio buttons
document.querySelectorAll('input[name="darkMode"]').forEach(radio => {
    radio.addEventListener('change', () => {
        saveSettings();
        applyDarkMode(radio.value);
    });
});

// AIC requests only get past the museum's Cloudflare challenge with an
// identifying header, which needs the artic.edu host permissions from the
// manifest. Chrome grants those at install; Firefox treats them as optional,
// so ask when the user switches the source on. Must run from a user gesture.
const AIC_ORIGINS = ['https://api.artic.edu/*', 'https://www.artic.edu/*'];

function ensureAICPermission() {
    if (!browserAPI.permissions || !browserAPI.permissions.request) return;
    try {
        const result = browserAPI.permissions.request({ origins: AIC_ORIGINS });
        if (result && typeof result.then === 'function') {
            result.catch((error) => console.warn('AIC permission request failed:', error));
        }
    } catch (error) {
        console.warn('AIC permission request failed:', error);
    }
}

document.getElementById('enableAIC').addEventListener('change', (event) => {
    if (event.target.checked) ensureAICPermission();
});

// Version and release date. The version comes from the manifest; the date
// is written to release.json by scripts/build.sh and is absent when the
// extension is loaded unpacked from the source tree.
async function showAbout() {
    const about = document.getElementById('about');
    const version = browserAPI.runtime.getManifest().version;
    let text = `Version ${version}`;
    try {
        const response = await fetch(browserAPI.runtime.getURL('release.json'));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const release = await response.json();
        if (release.version === version && /^\d{4}-\d{2}-\d{2}$/.test(release.date || '')) {
            const date = new Date(`${release.date}T00:00:00Z`);
            const formatted = date.toLocaleDateString(undefined, {
                year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
            });
            text += ` · Released ${formatted}`;
        }
    } catch (error) {
        text += ' · Development build';
    }
    about.textContent = text;
}
showAbout();

function saveSettings() {
    const settings = {
        enableWhitney: document.getElementById('enableWhitney').checked,
        enableAIC: document.getElementById('enableAIC').checked,
        enableCleveland: document.getElementById('enableCleveland').checked,
        enableMet: document.getElementById('enableMet').checked,
        enableWikimedia: document.getElementById('enableWikimedia').checked,
        darkMode: document.querySelector('input[name="darkMode"]:checked').value,
        highlightsOnly: document.getElementById('highlightsOnly').checked,
        publicDomainOnly: document.getElementById('publicDomainOnly').checked,
        historyLimit: parseInt(document.getElementById('historyLimit').value, 10) || 10
    };
    browserAPI.storage.local.set(settings, () => {
        showStatus('status');
        // The new tab page caches the next artwork against the current
        // settings; drop it so a changed source or filter takes effect
        // on the very next tab.
        browserAPI.storage.local.remove('museumArtPrefetched');
    });
}
