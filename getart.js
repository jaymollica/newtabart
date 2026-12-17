// Museum Art Browser Extension - Refactored with Postcard Feature
// Museum strings occasionally carry light markup, such as the Met's
// "Armor (<i>Yoroi</i>)". Render only inline formatting tags and treat
// everything else, attributes included, as plain text.
const INLINE_TAGS = new Set(['I', 'EM', 'B', 'STRONG', 'SUP', 'SUB']);

function appendInlineMarkup(target, value) {
    const el = target.jquery ? target[0] : target;
    const text = value == null ? '' : String(value);
    if (!/[<&]/.test(text)) {
        el.appendChild(document.createTextNode(text));
        return target;
    }
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const walk = (from, to) => {
        for (const node of from.childNodes) {
            if (node.nodeType === Node.TEXT_NODE) {
                to.appendChild(document.createTextNode(node.nodeValue));
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                if (INLINE_TAGS.has(node.tagName)) {
                    const clone = document.createElement(node.tagName.toLowerCase());
                    walk(node, clone);
                    to.appendChild(clone);
                } else {
                    walk(node, to);
                }
            }
        }
    };
    walk(doc.body, el);
    return target;
}

class MuseumArtApp {
    constructor() {
        this.museums = {
            wht: new WhitneyMuseum(),
            aic: new ArtInstituteChicago(),
            cma: new ClevelandMuseum(),
            met: new MetropolitanMuseum(),
            wmc: new WikimediaCommons()
        };
        
        this.activeMuseums = {
            wht: this.museums.wht,
            aic: this.museums.aic,
            cma: this.museums.cma,
            met: this.museums.met
        };
        
        this.maxHistoryItems = 10;
        this.highlightsOnly = false;
        this.publicDomainOnly = false;
        this.storageKey = 'museumArtHistory';
        this.favoritesKey = 'museumArtFavorites';
        this.prefetchKey = 'museumArtPrefetched';
        this.currentKey = 'museumArtCurrent';
        this.maxAttempts = 8;
        this.viewHistory = [];
        this.favorites = [];
        this.init();
    }

    async init() {
        await Promise.all([this.loadSettings(), this.loadHistory(), this.loadFavorites()]);
        this.applyDarkMode();
        $(document).ready(() => {
            this.showPrefetchedOrLoad();
        });
    }

    // ---- Prefetching ----
    // After an artwork is shown, the next one is fetched in the background
    // (image included, so it lands in the HTTP cache) and stored. The next
    // new tab shows it immediately instead of waiting on the museum APIs.

    settingsSignature() {
        return JSON.stringify({
            museums: Object.keys(this.activeMuseums).sort(),
            highlights: this.highlightsOnly,
            publicDomain: this.publicDomainOnly
        });
    }

    storageGet(keys) {
        return new Promise((resolve) => {
            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            browserAPI.storage.local.get(keys, (result) => resolve(result || {}));
        });
    }

    storageSet(data) {
        return new Promise((resolve) => {
            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            browserAPI.storage.local.set(data, () => resolve());
        });
    }

    storageRemove(key) {
        return new Promise((resolve) => {
            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            browserAPI.storage.local.remove(key, () => resolve());
        });
    }

    // ---- Back/forward ----
    // Extension pages are rebuilt from scratch when the user clicks through
    // to a museum and comes back, so without this the tab would show a
    // different work than the one they left. The displayed work is kept in
    // sessionStorage (per tab) and restored on back/forward navigations
    // only; fresh tabs and reloads still get a new work.

    isBackForwardNavigation() {
        try {
            const entry = performance.getEntriesByType('navigation')[0];
            return entry?.type === 'back_forward';
        } catch (error) {
            return false;
        }
    }

    rememberCurrent(data) {
        try {
            sessionStorage.setItem(this.currentKey, JSON.stringify(data));
        } catch (error) {
            console.warn('Could not remember current artwork:', error);
        }
    }

    restoreCurrent() {
        if (!this.isBackForwardNavigation()) return false;
        try {
            const raw = sessionStorage.getItem(this.currentKey);
            if (!raw) return false;
            const data = JSON.parse(raw);
            if (!data || !data.imgPath) return false;
            this.displayArtwork(data, { restored: true });
            return true;
        } catch (error) {
            console.warn('Could not restore current artwork:', error);
            return false;
        }
    }

    async showPrefetchedOrLoad() {
        if (this.restoreCurrent()) return;
        try {
            const result = await this.storageGet([this.prefetchKey]);
            const prefetched = result[this.prefetchKey];
            if (prefetched && prefetched.signature === this.settingsSignature() && prefetched.data?.imgPath) {
                // Claim it right away so a second tab opening at the same
                // moment is less likely to show the same piece.
                await this.storageRemove(this.prefetchKey);
                const loaded = await this.preloadImage(prefetched.data.imgPath);
                if (loaded) {
                    this.displayArtwork(prefetched.data);
                    return;
                }
            }
        } catch (error) {
            console.warn('Could not use prefetched artwork:', error);
        }
        this.loadRandomArtwork();
    }

    async prefetchNext(currentObjectURL) {
        for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
            const museum = this.getRandomMuseum();
            if (!museum) return;
            try {
                const data = await this.fetchRandomArtwork(museum);
                if (!data || !data.imgPath || data.objectURL === currentObjectURL) continue;
                const loaded = await this.preloadImage(data.imgPath);
                if (!loaded) continue;
                await this.storageSet({
                    [this.prefetchKey]: {
                        signature: this.settingsSignature(),
                        data: data,
                        savedAt: Date.now()
                    }
                });
                return;
            } catch (error) {
                console.warn('Prefetch attempt failed:', error);
            }
        }
    }

    async loadSettings() {
        return new Promise((resolve) => {
            const defaultSettings = {
                enableWhitney: true,
                enableAIC: true,
                enableCleveland: true,
                enableMet: true,
                enableWikimedia: false,
                darkMode: 'auto',
                highlightsOnly: false,
                publicDomainOnly: false,
                historyLimit: 10
            };

            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            browserAPI.storage.local.get(defaultSettings, (result) => {
                this.activeMuseums = {};
                if (result.enableWhitney) this.activeMuseums.wht = this.museums.wht;
                if (result.enableAIC) this.activeMuseums.aic = this.museums.aic;
                if (result.enableCleveland) this.activeMuseums.cma = this.museums.cma;
                if (result.enableMet) this.activeMuseums.met = this.museums.met;
                if (result.enableWikimedia) this.activeMuseums.wmc = this.museums.wmc;
                
                // Store dark mode setting
                this.darkModeSetting = result.darkMode || 'auto';
                this.highlightsOnly = !!result.highlightsOnly;
                this.publicDomainOnly = !!result.publicDomainOnly;
                this.maxHistoryItems = parseInt(result.historyLimit, 10) || 10;
                
                resolve();
            });
        });
    }

    isDarkModePreferred() {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    applyDarkMode() {
        let shouldBeDark = false;
        
        if (this.darkModeSetting === 'on') {
            shouldBeDark = true;
        } else if (this.darkModeSetting === 'auto') {
            shouldBeDark = this.isDarkModePreferred();
        }
        
        if (shouldBeDark) {
            document.body.classList.add('dark-mode');
        } else {
            document.body.classList.remove('dark-mode');
        }
        
        // Listen for system preference changes
        if (window.matchMedia && this.darkModeSetting === 'auto') {
            const darkModeQuery = window.matchMedia('(prefers-color-scheme: dark)');
            darkModeQuery.addListener(() => {
                if (this.darkModeSetting === 'auto') {
                    this.applyDarkMode();
                }
            });
        }
    }

    // With "public domain only" on, sources that can't supply such works
    // (the Whitney's API has none) sit the rotation out.
    eligibleMuseums() {
        const museums = Object.values(this.activeMuseums);
        if (!this.publicDomainOnly) return museums;
        return museums.filter(m => m.supportsPublicDomain);
    }

    getRandomMuseum() {
        const museums = this.eligibleMuseums();
        return museums[Math.floor(Math.random() * museums.length)];
    }

    async loadRandomArtwork(attempt = 1) {
        if (attempt > this.maxAttempts) {
            this.showLoadError();
            return;
        }
        const museum = this.getRandomMuseum();
        if (!museum) {
            this.showLoadError(this.publicDomainOnly
                ? 'None of the enabled art sources can show public domain works only. ' +
                  'Enable another source or turn off "Public domain only" below, then open a new tab.'
                : 'No art sources are enabled. Enable at least one below, then open a new tab.');
            return;
        }
        try {
            const artworkData = await this.fetchRandomArtwork(museum);
            if (!artworkData || !artworkData.imgPath) {
                return this.loadRandomArtwork(attempt + 1);
            }
            // Confirm the image actually loads before committing to it, so a
            // dead/blocked URL retries instead of leaving a blank tab.
            const loaded = await this.preloadImage(artworkData.imgPath);
            if (!loaded) {
                return this.loadRandomArtwork(attempt + 1);
            }
            this.displayArtwork(artworkData);
        } catch (error) {
            console.error('Error loading artwork:', error);
            this.loadRandomArtwork(attempt + 1);
        }
    }

    preloadImage(url, timeoutMs = 10000) {
        return new Promise((resolve) => {
            const img = new Image();
            const timer = setTimeout(() => {
                console.warn('Image load timed out:', url);
                img.src = '';
                resolve(false);
            }, timeoutMs);
            img.onload = () => {
                clearTimeout(timer);
                resolve(true);
            };
            img.onerror = () => {
                clearTimeout(timer);
                console.warn('Image failed to load:', url);
                resolve(false);
            };
            img.src = url;
        });
    }

    showLoadError(message) {
        const objectLink = $('<div class="objectLink">');
        const caption = $('<div class="captionContainer">');

        $('<p class="topLine"><span class="title">No artwork to show</span></p>')
            .appendTo(caption);
        $('<p class="descriptionContainer"></p>')
            .append($('<span class="description"></span>').text(message ||
                'The selected art source couldn\'t be reached — it may be temporarily ' +
                'unavailable. Try enabling more sources below, then open a new tab.'))
            .appendTo(caption);

        $('<a class="errorSettingsButton" href="options.html">⚙ Open Settings</a>')
            .appendTo(caption);

        caption.appendTo(objectLink);
        $('#objectContainer').empty().append(objectLink);
    }

    async fetchRandomArtwork(museum) {
        try {
            return await museum.fetchRandom({
                highlightsOnly: this.highlightsOnly,
                publicDomainOnly: this.publicDomainOnly
            });
        } catch (error) {
            console.error(`Error fetching from ${museum.museum}:`, error);
            throw error;
        }
    }

    // `restored` means the work is being shown again after a back/forward
    // navigation: it is already in history and the next work is already
    // prefetched, so neither is touched.
    displayArtwork(data, { restored = false } = {}) {
        const {
            imgPath, artistCulture, title, objectDate, nationality, culture,
            objectURL, description, museumName, docs, is_public_domain,
            museumShortcode, objectId, onlineURL, onlineLabel
        } = data;

        if (!restored) this.addToHistory(data);
        this.rememberCurrent(data);
        $('#objectContainer').empty();

        const objectLink = $('<div class="objectLink">');
        const imgContainer = $('<div class="imgContainer">');
        this.loadImage(imgPath, imgContainer);
        imgContainer.appendTo(objectLink);

        const captionContainer = $('<div class="captionContainer">');
        this.buildCaption(captionContainer, {
            title: this.formatTitle(title, objectDate),
            artist: artistCulture || culture,
            nationality, objectURL, objectDate, description,
            museumName, docs, is_public_domain,
            museumShortcode, objectId, onlineURL, onlineLabel
        });

        this.createFavoriteButton(captionContainer, data);

        captionContainer.appendTo(objectLink);
        objectLink.appendTo('#objectContainer');

        if (!restored) this.prefetchNext(objectURL);
    }

    loadImage(imgPath, container) {
        const img = new Image();
        img.onload = () => {
            $(`<img src="${imgPath}" style="display: none;">`)
                .appendTo(container)
                .fadeIn(1000);
        };
        img.src = imgPath;
    }

    formatTitle(title, objectDate) {
        return objectDate ? `${title}, ` : title;
    }

    buildCaption(container, data) {
        // Museum-supplied strings are rendered through appendInlineMarkup:
        // italics and the like survive, anything else is shown as text.
        $('<p class="topLine"></p>')
            .append(appendInlineMarkup($('<span class="title"></span>'), data.title))
            .append(appendInlineMarkup($('<span class="date"></span>'), data.objectDate))
            .appendTo(container);
        $('<p></p>')
            .append(appendInlineMarkup($('<span class="artist"></span>'), data.artist))
            .append(' ')
            .append(appendInlineMarkup($('<span class="nationality"></span>'), data.nationality))
            .appendTo(container);
        $('<p class="sourceLinkContainer"></p>')
            .append($('<a class="sourceLink"></a>').attr('href', data.objectURL).text(data.objectURL))
            .appendTo(container);

        if (data.onlineURL) {
            const online = $('<p class="onlineWorkContainer"><span class="onlineWork">This is an online work. </span></p>');
            $('<a class="onlineWorkLink"></a>').attr('href', data.onlineURL).text(data.onlineLabel || 'View it online').appendTo(online);
            online.appendTo(container);
        }

        if (data.description) {
            const objDescContainer = $('<p class="objectDescriptionContainer"></p>');
            const objDescSpan = $('<span class="objectDescription"></span>');
            objDescSpan.html(data.description);
            objDescSpan.appendTo(objDescContainer);
            objDescContainer.appendTo(container);
        }

        const description = $('<p class="descriptionContainer"><span class="description"></span></p>');
        description.find('.description')
            .append('This artwork is sourced from the ')
            .append($('<a></a>').attr('href', data.docs).text(`${data.museumName} Collection API`))
            .append('. This browser extension is not affiliated with the museum. The source code for the extension can be found on ')
            .append($('<a href="https://github.com/jaymollica/newtabart">github</a>'))
            .append('.');
        description.appendTo(container);

        // Footer links to the extension's own pages
        const footerLinks = $('<p class="footerLinks"></p>');
        $('<a class="footerLink" href="favorites.html">★ Favorites</a>').appendTo(footerLinks);
        $('<a class="footerLink" href="history.html">⏱ History</a>').appendTo(footerLinks);
        $('<a class="footerLink" id="settingsLink" href="options.html">⚙ Settings</a>').appendTo(footerLinks);
        footerLinks.appendTo(container);

        $('<br/>').appendTo(container);
        
        if (data.is_public_domain) {
            const objPublicDomainContainer = $('<p class="objectPublicDomainContainer"></p>');
            objPublicDomainContainer.html('<span class="description">This object is in the public domain.</span>');
            objPublicDomainContainer.appendTo(container);

            if (data.museumShortcode && data.objectId) {
                this.createPostcardButton(container, data.museumShortcode, data.objectId);
            }
        }
    }

    createPostcardButton(container, museumShortcode, objectId) {
        const postcardContainer = $('<p class="postcardContainer"></p>');
        const postcardButton = $('<button class="postcardButton">Create Postcard</button>');
        postcardButton.on('click', () => {
            const postcardUrl = `https://sweetpost.art/create?museum=${museumShortcode}&object_id=${objectId}`;
            window.open(postcardUrl, '_blank');
        });
        postcardButton.appendTo(postcardContainer);
        postcardContainer.appendTo(container);
    }

    createFavoriteButton(container, data) {
        const button = $('<button class="favoriteButton"></button>');
        const update = () => {
            const fav = this.isFavorite(data.objectURL);
            button.html(fav ? '★ Favorited' : '☆ Favorite');
            button.toggleClass('is-favorite', fav);
        };
        update();
        button.on('click', async () => {
            button.prop('disabled', true);
            await this.toggleFavorite(data);
            button.prop('disabled', false);
            update();
        });
        const favoriteContainer = $('<p class="favoriteContainer"></p>');
        button.appendTo(favoriteContainer);
        favoriteContainer.appendTo(container);
    }

    isFavorite(objectURL) {
        return (this.favorites || []).some(item => item.objectURL === objectURL);
    }

    async toggleFavorite(data) {
        // Re-read storage first: favorites can also change from the
        // history/favorites pages while this tab is open.
        await this.loadFavorites();
        if (!this.favorites) this.favorites = [];
        if (this.isFavorite(data.objectURL)) {
            this.favorites = this.favorites.filter(item => item.objectURL !== data.objectURL);
        } else {
            this.favorites.unshift({
                title: data.title,
                artist: data.artistCulture || data.culture || '',
                museum: data.museumName,
                objectURL: data.objectURL,
                imgPath: data.imgPath,
                objectDate: data.objectDate || '',
                is_public_domain: data.is_public_domain,
                museumShortcode: data.museumShortcode,
                objectId: data.objectId,
                timestamp: new Date().toLocaleString()
            });
        }
        this.saveFavorites();
    }

    loadFavorites() {
        return new Promise((resolve) => {
            try {
                const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
                if (typeof browserAPI !== 'undefined' && browserAPI.storage) {
                    browserAPI.storage.local.get([this.favoritesKey], (result) => {
                        this.favorites = result[this.favoritesKey] || [];
                        resolve();
                    });
                    return;
                }
                const saved = localStorage.getItem(this.favoritesKey);
                this.favorites = saved ? JSON.parse(saved) : [];
            } catch (error) {
                console.error('Error loading favorites from storage:', error);
                this.favorites = [];
            }
            resolve();
        });
    }

    saveFavorites() {
        try {
            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            if (typeof browserAPI !== 'undefined' && browserAPI.storage) {
                const data = {};
                data[this.favoritesKey] = this.favorites;
                browserAPI.storage.local.set(data);
            } else {
                localStorage.setItem(this.favoritesKey, JSON.stringify(this.favorites));
            }
        } catch (error) {
            console.error('Error saving favorites to storage:', error);
        }
    }

    addToHistory(data) {
        const historyItem = {
            title: data.title,
            artist: data.artistCulture || data.culture,
            museum: data.museumName,
            objectURL: data.objectURL,
            imgPath: data.imgPath,
            timestamp: new Date().toLocaleString(),
            is_public_domain: data.is_public_domain,
            museumShortcode: data.museumShortcode,
            objectId: data.objectId
        };

        this.viewHistory = this.viewHistory.filter(item => item.objectURL !== historyItem.objectURL);
        this.viewHistory.unshift(historyItem);

        if (this.viewHistory.length > this.maxHistoryItems) {
            this.viewHistory = this.viewHistory.slice(0, this.maxHistoryItems);
        }

        this.saveHistory();
    }

    loadHistory() {
        return new Promise((resolve) => {
            try {
                const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
                if (typeof browserAPI !== 'undefined' && browserAPI.storage) {
                    browserAPI.storage.local.get([this.storageKey], (result) => {
                        this.viewHistory = result[this.storageKey] || [];
                        resolve();
                    });
                    return;
                }
                const saved = localStorage.getItem(this.storageKey);
                this.viewHistory = saved ? JSON.parse(saved) : [];
            } catch (error) {
                console.error('Error loading history from storage:', error);
                this.viewHistory = [];
            }
            resolve();
        });
    }

    saveHistory() {
        try {
            const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
            if (typeof browserAPI !== 'undefined' && browserAPI.storage) {
                const data = {};
                data[this.storageKey] = this.viewHistory;
                browserAPI.storage.local.set(data);
            } else {
                localStorage.setItem(this.storageKey, JSON.stringify(this.viewHistory));
            }
        } catch (error) {
            console.error('Error saving history to storage:', error);
        }
    }
}

class Museum {
    static REQUEST_TIMEOUT_MS = 4000;

    constructor(config) {
        Object.assign(this, config);
    }

    // Fetch JSON with a hard timeout. A museum API that accepts the
    // connection but answers slowly would otherwise hold the tab for as
    // long as the browser allows; aborting lets the retry loop move on.
    async fetchJson(url, timeoutMs = Museum.REQUEST_TIMEOUT_MS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                signal: controller.signal,
                headers: this.requestHeaders || {}
            });
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            return await response.json();
        } catch (error) {
            if (error.name === 'AbortError') {
                throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    // Fetch one random artwork, formatted. Museums that can filter to
    // curated highlights override getHighlightUrl() (or fetchHighlight()
    // when it takes more than one request); others ignore the option.
    // Museums with `supportsPublicDomain` take `publicDomainOnly` into
    // account when building their URLs; the result is checked here too, so
    // a filter the API quietly ignored still never shows a copyrighted work.
    async fetchRandom(options = {}) {
        const { highlightsOnly = false, publicDomainOnly = false } = options;
        if (publicDomainOnly && !this.supportsPublicDomain) return { imgPath: '' };
        let result;
        if (highlightsOnly && this.supportsHighlights) {
            result = await this.fetchHighlight(options);
        } else {
            result = await this.formatData(await this.fetchJson(this.getRandomUrl(options)));
        }
        return this.checkPublicDomain(result, publicDomainOnly);
    }

    async fetchHighlight(options = {}) {
        const data = await this.fetchJson(this.getHighlightUrl(options));
        return this.formatData(data);
    }

    checkPublicDomain(result, publicDomainOnly) {
        if (publicDomainOnly && result && result.imgPath && !result.is_public_domain) {
            console.warn(`${this.museum} returned a non-public-domain work under the public domain filter; skipping ${result.objectURL}`);
            return { imgPath: '' };
        }
        return result;
    }

    getRandomUrl() {
        throw new Error('getRandomUrl must be implemented by subclass');
    }
    async formatData(data) {
        throw new Error('formatData must be implemented by subclass');
    }
}

class WhitneyMuseum extends Museum {
    constructor() {
        super({
            museum: "Whitney Museum",
            shortname: "wht",
            endPoint: "https://whitney.org/api/artworks/",
            docs: "https://whitney.org/about/website/api",
            maxInt: "27254",
            supportsHighlights: true
        });
    }

    // The API can pick a random work itself. Guessing an ID instead (the
    // old approach) hit a work with an image only about half the time.
    getRandomUrl() {
        return `${this.endPoint}?q%5Bs%5D=random&per_page=1`;
    }

    // Fallback: guess an ID, as before the random sort was used.
    getRandomIdUrl() {
        const randInt = Math.floor(Math.random() * this.maxInt);
        return `${this.endPoint}${randInt}`;
    }

    // The random pick occasionally lands on a work without an image; each
    // pick is cheap, so try a few before handing a miss back to the caller.
    static RANDOM_TRIES = 3;

    // The random sort is undocumented. If the museum ever drops it the API
    // would still answer 200, just with the same first work every time, so
    // the last pick is remembered across tabs and the same work coming back
    // this many times in a row switches to ID guessing for a day.
    static RANDOM_STATE_KEY = 'museumArtWhitneyRandom';
    static RANDOM_REPEATS_TO_DISTRUST = 3;
    static RANDOM_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

    async fetchRandom({ highlightsOnly = false, publicDomainOnly = false } = {}) {
        // Nothing in the Whitney's API is marked public domain.
        if (publicDomainOnly) return { imgPath: '' };
        if (highlightsOnly && this.supportsHighlights) {
            return this.fetchHighlight();
        }
        const state = await this.loadRandomState();
        const useRandomSort = !(state.fallbackUntil > Date.now());
        let result = { imgPath: '' };
        for (let i = 0; i < WhitneyMuseum.RANDOM_TRIES; i++) {
            let data;
            try {
                data = await this.fetchJson(useRandomSort ? this.getRandomUrl() : this.getRandomIdUrl());
            } catch (error) {
                // A guessed ID that doesn't exist answers 404: just a miss.
                if (!useRandomSort && /status: 404/.test(error.message)) continue;
                throw error;
            }
            result = await this.formatData(data);
            if (useRandomSort) await this.noteRandomPick(state, result.objectId);
            if (result.imgPath) break;
        }
        return result;
    }

    async noteRandomPick(state, objectId) {
        if (!objectId) return;
        if (objectId === state.lastId) {
            state.repeats += 1;
        } else {
            state.lastId = objectId;
            state.repeats = 1;
        }
        if (state.repeats >= WhitneyMuseum.RANDOM_REPEATS_TO_DISTRUST) {
            console.warn(`Whitney random sort returned work ${objectId} ${state.repeats} times in a row; guessing IDs instead for a day.`);
            state.fallbackUntil = Date.now() + WhitneyMuseum.RANDOM_RETRY_AFTER_MS;
            state.repeats = 0;
        }
        await this.saveRandomState(state);
    }

    loadRandomState() {
        return new Promise((resolve) => {
            const empty = { lastId: null, repeats: 0, fallbackUntil: 0 };
            try {
                const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
                browserAPI.storage.local.get([WhitneyMuseum.RANDOM_STATE_KEY], (result) => {
                    resolve(Object.assign(empty, result?.[WhitneyMuseum.RANDOM_STATE_KEY]));
                });
            } catch (error) {
                resolve(empty);
            }
        });
    }

    saveRandomState(state) {
        return new Promise((resolve) => {
            try {
                const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
                browserAPI.storage.local.set({ [WhitneyMuseum.RANDOM_STATE_KEY]: state }, () => resolve());
            } catch (error) {
                resolve();
            }
        });
    }

    // The Whitney has no curated highlight flag, but exposes `popularity`,
    // a 0..1 rank by views over the last 30 days. Only a few hundred works
    // have a rank at all; 0.5 and up is roughly the 200 most-viewed pieces.
    getHighlightUrl() {
        return `${this.endPoint}?q%5Bpopularity_gteq%5D=0.5&q%5Bs%5D=random&per_page=1`;
    }

    async fetchHighlight() {
        return this.formatData(await this.fetchJson(this.getHighlightUrl()));
    }

    // Accepts both a single record ({data: {...}}) and a one-item list
    // ({data: [...]}) as the random and highlight endpoints return.
    async formatData(data) {
        const record = Array.isArray(data.data) ? data.data[0] : data.data;
        if (!record) return { imgPath: '' };
        let artistName = record.attributes?.display_artist_text || '';
        if (!artistName && record.relationships?.artists?.data?.length > 0) {
            const artistId = record.relationships.artists.data[0].id;
            artistName = await this.getArtist(artistId);
        }
        const objectId = record.attributes?.tms_id || '';
        const title = record.attributes?.title || '';
        const online = await this.getOnlineWork(record, title);
        return {
            imgPath: record.attributes?.images?.[0]?.url || '',
            artistCulture: artistName,
            title: title,
            nationality: '',
            objectDate: record.attributes?.display_date || '',
            objectURL: objectId ? `https://whitney.org/collection/works/${objectId}` : '',
            description: record.attributes?.object_label || '',
            museumName: this.museum,
            docs: this.docs,
            is_public_domain: false,
            museumShortcode: this.shortname,
            objectId: objectId,
            onlineURL: online.url,
            onlineLabel: online.label
        };
    }

    // artport is the Whitney's online gallery of net art. Its works are
    // marked by department but the artwork record has no link to them. The
    // artist's exhibitions do include the commission's project page (which
    // links the live work), so link that when one unambiguously matches the
    // work's title; otherwise fall back to the artport landing page.
    static ARTPORT_URL = 'https://whitney.org/artport';

    async getOnlineWork(record, title) {
        const none = { url: '', label: '' };
        if (record?.attributes?.department !== 'artport') return none;
        const artistId = record?.relationships?.artists?.data?.[0]?.id;
        const needle = title.trim().toLowerCase();
        if (artistId && needle.length >= 3) {
            try {
                const list = await this.fetchJson(`https://whitney.org/api/artists/${artistId}/exhibitions`);
                const match = (list.data || []).find((ex) => {
                    const exTitle = (ex.attributes?.title || '').toLowerCase();
                    const url = ex.attributes?.url || '';
                    return url.startsWith('/exhibitions/') && exTitle.includes(needle);
                });
                if (match) {
                    return { url: `https://whitney.org${match.attributes.url}`, label: 'View the project page' };
                }
            } catch (error) {
                console.warn('Could not look up artport project page:', error);
            }
        }
        return { url: WhitneyMuseum.ARTPORT_URL, label: 'Explore it on artport' };
    }

    async getArtist(id) {
        try {
            const data = await this.fetchJson(`https://whitney.org/api/artists/${id}`);
            return data.data?.attributes?.display_name || '';
        } catch (error) {
            console.error(`Error fetching artist ${id}:`, error);
            return '';
        }
    }
}

// AIC fronts both its API and its IIIF image server with a Cloudflare bot
// challenge that answers plain requests with HTTP 403 (see
// art-institute-of-chicago/data-aggregator#157). Requests that carry the
// AIC-User-Agent header their docs ask for are let through, so we send it
// on API fetches here and on image loads via the declarativeNetRequest
// rule in rules/aic-headers.json (an <img> can't set headers itself).
// Both need the artic.edu host permissions in the manifest: without them
// the custom header triggers a CORS preflight, which the challenge blocks.
class ArtInstituteChicago extends Museum {
    static USER_AGENT = 'New Tab New Art (https://sweetpost.art)';

    constructor() {
        super({
            museum: "Art Institute of Chicago",
            shortname: "aic",
            endPoint: "https://api.artic.edu/api/v1/artworks/",
            docs: "https://api.artic.edu/docs/",
            // Total artworks reported by the API's pagination (Dec 2026).
            maxInt: "133419",
            searchEndPoint: "https://api.artic.edu/api/v1/artworks/search",
            // Highest ID among public-domain works with an image (Dec 2026).
            maxPublicDomainId: 287672,
            supportsPublicDomain: true,
            requestHeaders: { 'AIC-User-Agent': ArtInstituteChicago.USER_AGENT }
        });
    }

    // Request only the fields we use to keep the payload small; `config`
    // (with iiif_url) is always returned regardless of this parameter.
    static FIELDS = [
        'id', 'title', 'image_id', 'thumbnail', 'artist_display',
        'place_of_origin', 'date_display', 'category_titles',
        'description', 'is_public_domain'
    ];

    getRandomUrl({ publicDomainOnly = false } = {}) {
        if (publicDomainOnly) return this.getPublicDomainUrl();
        const randInt = Math.floor(Math.random() * this.maxInt);
        return `${this.endPoint}?limit=1&page=${randInt}&fields=${ArtInstituteChicago.FIELDS.join(',')}`;
    }

    // The search endpoint can filter on is_public_domain but only pages the
    // first 1,000 results, so instead of a random page this asks for the
    // first qualifying work at or above a random ID. The response has the
    // same shape as the list endpoint, `config` included.
    getPublicDomainUrl() {
        const floor = Math.floor(Math.random() * this.maxPublicDomainId);
        const params = {
            query: { bool: { must: [
                { term: { is_public_domain: true } },
                { exists: { field: 'image_id' } },
                { range: { id: { gte: floor } } }
            ] } },
            sort: [{ id: 'asc' }],
            limit: 1,
            fields: ArtInstituteChicago.FIELDS
        };
        return `${this.searchEndPoint}?params=${encodeURIComponent(JSON.stringify(params))}`;
    }

    async formatData(data) {
        if (!data.data || data.data.length === 0) {
            return { imgPath: '' };
        }
        const artwork = data.data[0];
        let imgUrl = '';
        if (artwork.image_id) {
            const imgBaseUrl = data.config.iiif_url;
            // AIC's IIIF (v2) server rejects upscaling with a 403, so never
            // request a width larger than the source image.
            const sourceWidth = artwork.thumbnail?.width;
            const width = sourceWidth ? Math.min(843, sourceWidth) : 843;
            imgUrl = `${imgBaseUrl}/${artwork.image_id}/full/${width},/0/default.jpg`;
        }
        return {
            imgPath: imgUrl,
            artistCulture: artwork.artist_display || '',
            title: artwork.title || '',
            nationality: artwork.place_of_origin || '',
            objectDate: artwork.date_display || '',
            objectURL: `https://www.artic.edu/artworks/${artwork.id}`,
            culture: artwork.category_titles || '',
            description: artwork.description || '',
            museumName: this.museum,
            docs: this.docs,
            is_public_domain: artwork.is_public_domain || false,
            museumShortcode: this.shortname,
            objectId: artwork.id
        };
    }
}

class ClevelandMuseum extends Museum {
    constructor() {
        super({
            museum: "Cleveland Museum of Art",
            shortname: "cma",
            endPoint: "https://openaccess-api.clevelandart.org/api/artworks/",
            docs: "https://openaccess-api.clevelandart.org/",
            maxInt: "29144",
            supportsHighlights: true,
            supportsPublicDomain: true,
            // Result counts per filter combination, used to pick a random
            // offset. Starting guesses (Dec 2026); each response's own total
            // replaces them. `has_image=1` is implied throughout.
            totals: {
                '': 29144,
                'cc0=1': 41907,
                'highlight=1': 246,
                'highlight=1&cc0=1': 200
            }
        });
    }

    // `cc0=1` is the API's own filter for works released under CC0, which
    // is what the museum means by public domain.
    filterQuery({ highlight = false, publicDomainOnly = false } = {}) {
        const parts = [];
        if (highlight) parts.push('highlight=1');
        if (publicDomainOnly) parts.push('cc0=1');
        return parts.join('&');
    }

    buildUrl(filter) {
        const total = this.totals[filter] || 1;
        const skip = Math.floor(Math.random() * total);
        const query = filter ? `${filter}&` : '';
        return `${this.endPoint}?${query}has_image=1&limit=1&skip=${skip}`;
    }

    getRandomUrl(options = {}) {
        return this.buildUrl(this.filterQuery({ publicDomainOnly: options.publicDomainOnly }));
    }

    getHighlightUrl(options = {}) {
        return this.buildUrl(this.filterQuery({ highlight: true, publicDomainOnly: options.publicDomainOnly }));
    }

    async fetchRandom(options = {}) {
        const { highlightsOnly = false, publicDomainOnly = false } = options;
        const filter = this.filterQuery({ highlight: highlightsOnly, publicDomainOnly });
        const data = await this.fetchJson(this.buildUrl(filter));
        if (data.info?.total) this.totals[filter] = data.info.total;
        return this.checkPublicDomain(await this.formatData(data), publicDomainOnly);
    }

    // Cleveland's wall text field is almost always empty, but `description`
    // carries a paragraph of curatorial prose on over half of works and
    // `did_you_know` a one-liner on most. Both may contain light markup.
    describe(artwork) {
        const clean = (v) => (typeof v === 'string' && v !== 'null') ? v.trim() : '';
        const parts = [];
        const prose = clean(artwork.wall_description) || clean(artwork.description);
        if (prose) parts.push(prose);
        const fact = clean(artwork.did_you_know);
        if (fact) parts.push(`<em>Did you know?</em> ${fact}`);
        return parts.join('<br><br>');
    }

    async formatData(data) {
        if (!data.data || data.data.length === 0) {
            return { imgPath: '' };
        }
        const artwork = data.data[0];
        const artist = artwork.creators?.length > 0 ? artwork.creators[0].description : '';
        const isPublicDomain = artwork.share_license_status === 'CC0';
        return {
            imgPath: artwork.images?.web?.url || '',
            artistCulture: artist,
            title: artwork.title || '',
            nationality: artwork.artistNationality || '',
            objectDate: artwork.creation_date || '',
            objectURL: artwork.url || '',
            culture: artwork.culture?.[0] || '',
            description: this.describe(artwork),
            museumName: this.museum,
            docs: this.docs,
            is_public_domain: isPublicDomain,
            museumShortcode: this.shortname,
            objectId: artwork.id
        };
    }
}

class MetropolitanMuseum extends Museum {
    constructor() {
        super({
            museum: "Metropolitan Museum of Art",
            shortname: "met",
            endPoint: "https://collectionapi.metmuseum.org/public/collection/v1/objects/",
            docs: "https://metmuseum.github.io/",
            maxInt: "471581",
            searchEndPoint: "https://collectionapi.metmuseum.org/public/collection/v1.1/search",
            supportsHighlights: true,
            // The Met only serves images for open-access works, so random
            // picks are public domain in practice; the flag is checked anyway.
            supportsPublicDomain: true,
            // Works the Met marks isHighlight and that have images. Updated
            // from the API's own total after the first highlight request.
            highlightTotal: 2301
        });
    }

    static RANDOM_ID_TRIES = 6;

    getRandomUrl() {
        const randInt = Math.floor(Math.random() * this.maxInt);
        return `${this.endPoint}${randInt}`;
    }

    // IDs are sparse: a random one is a deleted record ~40% of the time and
    // an imageless one a further ~20%. The search API can't help (it only
    // pages the first 10,000 results of any query), so try a few IDs here;
    // each miss is a fast response, and one attempt from the caller's
    // budget then nearly always yields a work.
    async fetchRandom({ highlightsOnly = false, publicDomainOnly = false } = {}) {
        if (highlightsOnly && this.supportsHighlights) {
            return this.checkPublicDomain(await this.fetchHighlight(), publicDomainOnly);
        }
        for (let i = 0; i < MetropolitanMuseum.RANDOM_ID_TRIES; i++) {
            try {
                const data = await this.fetchJson(this.getRandomUrl());
                if (!data.primaryImageSmall) continue;
                if (publicDomainOnly && !data.isPublicDomain) continue;
                return this.formatData(data);
            } catch (error) {
                // A missing ID answers 404; anything else (timeout, outage)
                // is worth surfacing so the caller moves to another museum.
                if (!/status: 404/.test(error.message)) throw error;
            }
        }
        return { imgPath: '' };
    }

    getHighlightUrl() {
        const offset = Math.floor(Math.random() * this.highlightTotal);
        return `${this.searchEndPoint}?isHighlight=true&hasImages=true&q=*&limit=1&offset=${offset}`;
    }

    // Two requests: the paginated search gives one object ID at a random
    // offset, then the object endpoint gives the record itself.
    async fetchHighlight() {
        const search = await this.fetchJson(this.getHighlightUrl());
        if (search.total) {
            this.highlightTotal = search.total;
        }
        const objectId = search.objectIDs?.[0];
        if (!objectId) return { imgPath: '' };
        const data = await this.fetchJson(`${this.endPoint}${objectId}`);
        return this.formatData(data);
    }

    async formatData(data) {
        return {
            imgPath: data.primaryImageSmall || '',
            artistCulture: data.artistDisplayName || '',
            title: data.title || '',
            nationality: data.artistNationality || '',
            objectDate: data.objectDate || '',
            objectURL: data.objectURL || '',
            culture: data.culture || '',
            description: data.wall_description || '',
            museumName: this.museum,
            docs: this.docs,
            is_public_domain: data.isPublicDomain || false,
            museumShortcode: this.shortname,
            objectId: data.objectID
        };
    }
}

class WikimediaCommons extends Museum {
    constructor() {
        super({
            museum: "Wikimedia Commons",
            shortname: "wmc",
            endPoint: "https://commons.wikimedia.org/w/api.php",
            docs: "https://commons.wikimedia.org/wiki/Commons:API",
            searchTerms: [
                'painting oil canvas', 'sculpture marble bronze', 'renaissance art',
                'impressionist painting', 'portrait painting', 'landscape painting',
                'ancient sculpture', 'modern art', 'classical art', 'baroque painting'
            ],
            // Commons search has no usable license filter through this API,
            // so the 50 results of each query are filtered here instead.
            supportsPublicDomain: true
        });
    }

    async fetchRandom(options = {}) {
        const { publicDomainOnly = false } = options;
        const data = await this.fetchJson(this.getRandomUrl());
        return this.checkPublicDomain(await this.formatData(data, { publicDomainOnly }), publicDomainOnly);
    }

    // Year parsing shared by the caption date and the public domain test.
    static parseYear(rawDate) {
        const wikidataMatch = rawDate.match(/\+?(\d{4})-/);
        if (wikidataMatch) return parseInt(wikidataMatch[1]);
        const yearMatch = rawDate.match(/(\d{4})/);
        return yearMatch ? parseInt(yearMatch[1]) : null;
    }

    // The file URL without Commons' utm_* query string.
    static filePath(url) {
        return (url || '').split('?')[0];
    }

    static stripHtml(html) {
        if (!html) return '';
        return new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
    }

    // Public domain means the file's license says so (CC0 or a public
    // domain mark) or the artwork itself is marked out of copyright and is
    // old enough for that to hold everywhere.
    static isPublicDomain(metadata) {
        const strip = WikimediaCommons.stripHtml;
        const rawDate = strip(metadata.DateTimeOriginal?.value) || strip(metadata.DateTime?.value) || '';
        const year = WikimediaCommons.parseYear(rawDate);
        const licenseShortName = metadata.LicenseShortName?.value || '';
        const licenseUrl = metadata.LicenseUrl?.value || '';
        const copyrightStatus = (metadata.Copyrighted?.value || '').toLowerCase();
        const publicDomainLicenses = ['CC0', 'Public domain', 'PD', 'PDM'];
        const isArtworkPublicDomain = copyrightStatus.includes('false') || copyrightStatus.includes('public domain');
        const hasCompatibleLicense = publicDomainLicenses.some(license =>
            licenseShortName.includes(license) || licenseUrl.includes('publicdomain')
        );
        const isOldEnough = year && year < 1928;
        return (isArtworkPublicDomain || hasCompatibleLicense) && (isOldEnough || hasCompatibleLicense);
    }

    getRandomUrl() {
        const searchTerm = this.searchTerms[Math.floor(Math.random() * this.searchTerms.length)];
        const offset = Math.floor(Math.random() * 100);
        return `${this.endPoint}?action=query&format=json&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(searchTerm)}&gsrlimit=50&gsroffset=${offset}&prop=imageinfo&iiprop=url|extmetadata|size&origin=*`;
    }

    async formatData(data, { publicDomainOnly = false } = {}) {
        try {
            if (!data.query || !data.query.pages) return { imgPath: '' };
            const pages = Object.values(data.query.pages);
            let imagesOnly = pages.filter(page => {
                if (!page.imageinfo || !page.imageinfo[0]) return false;
                const info = page.imageinfo[0];
                const hasUrl = info.url;
                // Commons appends tracking parameters to file URLs, so test
                // the path, not the whole URL.
                const isImageType = info.url && /\.(jpg|jpeg|png)$/i.test(WikimediaCommons.filePath(info.url));
                const hasSize = info.width && info.height;
                const goodSize = info.width >= 400 && info.height >= 400;
                const notTooBig = info.width <= 5000 && info.height <= 5000;
                return hasUrl && isImageType && hasSize && goodSize && notTooBig;
            });
            if (publicDomainOnly) {
                imagesOnly = imagesOnly.filter(page =>
                    WikimediaCommons.isPublicDomain(page.imageinfo[0].extmetadata || {}));
            }
            if (imagesOnly.length === 0) return { imgPath: '' };
            
            const randomPage = imagesOnly[Math.floor(Math.random() * imagesOnly.length)];
            const imageInfo = randomPage.imageinfo[0];
            const metadata = imageInfo.extmetadata || {};
            const stripHtml = WikimediaCommons.stripHtml;
            
            let rawTitle = stripHtml(metadata.ObjectName?.value) || 
                        stripHtml(metadata.ImageDescription?.value) || 
                        randomPage.title.replace('File:', '').replace(/\.(jpg|jpeg|png)$/i, '');
            const wikidataLabelMatch = rawTitle.match(/label QS:[^,]+,"([^"]+)"/);
            if (wikidataLabelMatch) {
                rawTitle = wikidataLabelMatch[1];
            } else {
                rawTitle = rawTitle.replace(/label QS:[^\s,]+,?\s*/g, '').trim();
            }
            
            const title = rawTitle;
            const artist = stripHtml(metadata.Artist?.value) || stripHtml(metadata.Credit?.value) || 'Unknown';
            const rawDate = stripHtml(metadata.DateTimeOriginal?.value) || stripHtml(metadata.DateTime?.value) || '';
            
            let displayDate = rawDate;
            const year = WikimediaCommons.parseYear(rawDate);
            if (year && /\+?\d{4}-/.test(rawDate)) {
                displayDate = year.toString();
            } else {
                const yearMatch = rawDate.match(/(\d{4})/);
                if (yearMatch) {
                    displayDate = rawDate;
                }
            }
            
            const description = stripHtml(metadata.ImageDescription?.value) || '';
            const filename = randomPage.title.replace('File:', '');
            const isPublicDomain = WikimediaCommons.isPublicDomain(metadata);
            
            return {
                imgPath: WikimediaCommons.filePath(imageInfo.url),
                artistCulture: artist.substring(0, 200),
                title: title.substring(0, 200),
                nationality: '',
                objectDate: displayDate,
                objectURL: imageInfo.descriptionurl,
                culture: '',
                description: description.substring(0, 300),
                museumName: this.museum,
                docs: this.docs,
                is_public_domain: isPublicDomain,
                museumShortcode: this.shortname,
                objectId: filename
            };
        } catch (error) {
            console.error('Error formatting Wikimedia Commons data:', error);
            return { imgPath: '' };
        }
    }
}

const museumApp = new MuseumArtApp();