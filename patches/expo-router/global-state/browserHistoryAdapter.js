// Based on React Navigation's `createMemoryHistory`.
// https://github.com/react-navigation/react-navigation/blob/main/packages/native/src/createMemoryHistory.tsx
"use strict";
Object.defineProperty(exports, "__esModule", {
    value: true
});
Object.defineProperty(exports, "createBrowserHistoryAdapter", {
    enumerable: true,
    get: function() {
        return createBrowserHistoryAdapter;
    }
});
function createBrowserHistoryAdapter() {
    // Pending callbacks for `history.go(n)`, with the entry each traversal targets.
    const pending = [];
    // Navigation API entry keys of this adapter's traversals whose popstate has not fired yet, in call
    // order. Chrome settles `finished` before the traversal's popstate.
    const traversals = [];
    // Navigation API entry keys of the ids this page wrote. Safari reads the history state as null once
    // an iframe pushes its own entry, while the navigation entry keeps the state written with it.
    const keys = new Map();
    const ids = new Map();
    const currentId = ()=>{
        const entry = window.navigation?.currentEntry;
        if (!entry) {
            const id = window.history.state?.id;
            return typeof id === 'string' ? id : null;
        }
        const recorded = ids.get(entry.key);
        if (recorded) {
            return recorded;
        }
        // An entry from an earlier page load is known by its navigation key, like the ones the router
        // tracks from before a refresh. An entry the browser created on its own has no state.
        const stored = entry.getState()?.id ?? window.history.state?.id;
        return typeof stored === 'string' ? `nav:${entry.key}` : null;
    };
    const record = (id)=>{
        const entry = window.navigation?.currentEntry;
        if (!entry) {
            return;
        }
        window.navigation.updateCurrentEntry({
            state: {
                id
            }
        });
        keys.set(id, entry.key);
        ids.set(entry.key, id);
    };
    const readChange = ()=>{
        const { pathname, search, hash } = window.location;
        return {
            id: currentId(),
            path: pathname + search + hash
        };
    };
    const push = (id, path)=>{
        // The browser is already on this entry when React replays a batch after an urgent update.
        if (currentId() === id) {
            // The replay may resolve to a different URL for the same entry. Replace updates that URL
            // without adding a duplicate; returning here would keep the earlier URL.
            window.history.replaceState({
                id
            }, '', path);
            record(id);
            return;
        }
        // The state object only holds an id: browsers limit its size and the navigation state may hold
        // non-serializable values.
        window.history.pushState({
            id
        }, '', path);
        record(id);
    };
    const replace = (id, path)=>{
        window.history.replaceState({
            id
        }, '', path);
        record(id);
    };
    // `history.go(n)` is asynchronous, there are a couple of things to keep in mind:
    // - it won't do anything if we can't go `n` steps, the `popstate` event won't fire.
    // - each `history.go(n)` call will trigger a separate `popstate` event with correct location.
    // - the `popstate` event fires before the next frame after calling `history.go(n)`.
    const go = ({ delta: n, entryId, index, length })=>{
        if (n === 0) {
            return Promise.resolve();
        }
        // Frames the user navigated, like the identity verification one, add browser entries a counted
        // jump misses. The navigation API goes to the exact entry, waits as long as it takes, and only
        // ignores its own popstate. When the browser dropped that entry, the app stays, and the replace
        // that follows updates the URL in place.
        const key = entryId === undefined ? undefined : keys.get(entryId) ?? (entryId.startsWith('nav:') ? entryId.slice(4) : undefined);
        const moves = key !== undefined && key !== window.navigation?.currentEntry?.key;
        const traversal = key === undefined ? undefined : window.navigation?.traverseTo(key);
        if (traversal) {
            if (moves) {
                traversals.push(key);
            }
            const forget = ()=>{
                const position = traversals.indexOf(key);
                if (position > -1) {
                    traversals.splice(position, 1);
                }
            };
            traversal.committed.catch(forget);
            return traversal.finished.then(()=>undefined, forget);
        }
        // Without the navigation API, skip a jump longer than the entries the browser keeps, since it
        // would do nothing and the URL would never change.
        if (index !== undefined && length !== undefined && -n > window.history.length - length + index) {
            return Promise.resolve();
        }
        // When we call `history.go`, `popstate` will fire when there's history to go back to
        // So we need to somehow handle following cases:
        // - There's history to go back, `history.go` is called, and `popstate` fires
        // - No history to go back, but `history.go` was called, browser has no API to detect it
        return new Promise((resolve)=>{
            const done = ()=>{
                clearTimeout(timer);
                window.removeEventListener('popstate', onPopState);
                const index = pending.indexOf(done);
                if (index > -1) {
                    pending.splice(index, 1);
                }
                resolve();
            };
            pending.push(done);
            // If navigation didn't happen within 1000ms, assume that it won't happen
            // This may not be accurate, but hopefully it won't take so much time
            // In Chrome, navigation seems to happen instantly in next microtask
            // But on Firefox, the traversal can take much longer when the main thread is busy,
            // e.g. it was measured to take up to ~900ms while rendering a new screen
            // We're using a hacky timeout since there doesn't seem to be way to know for sure
            const timer = setTimeout(done, 1000);
            const onPopState = ()=>done();
            window.addEventListener('popstate', onPopState);
            window.history.go(n);
        });
    };
    // Commands run one after another because `go` is asynchronous.
    let queue = Promise.resolve();
    let replacementInBatch;
    const apply = (command)=>{
        if (command.op === 'replace-location' && !replacementInBatch) {
            replacementInBatch = {
                leavesDocument: false
            };
            Promise.resolve().then(()=>{
                replacementInBatch = undefined;
            });
        }
        const replacement = replacementInBatch;
        queue = queue.then(()=>{
            // Keep the source entry current until the document navigation replaces it. An in-place
            // update can still attach the router's entry ID during startup.
            if (replacement?.leavesDocument && (command.op === 'push' || command.op === 'go')) {
                return;
            }
            switch(command.op){
                case 'push':
                    push(command.entryId, command.path);
                    return undefined;
                case 'replace':
                    replace(command.entryId, command.path);
                    return undefined;
                case 'go':
                    return go(command);
                case 'replace-location':
                    try {
                        const source = window.location.href.split('#', 1)[0];
                        window.location.replace(command.href);
                        const destination = new URL(command.href, document.baseURI);
                        if (replacement && (destination.protocol === 'http:' || destination.protocol === 'https:') && (!destination.href.includes('#') || destination.href.split('#', 1)[0] !== source)) {
                            replacement.leavesDocument = true;
                        }
                    } catch (error) {
                        console.error(error);
                    }
                    return undefined;
            }
        });
    };
    // Browsers emit `popstate` when selecting a history entry, including Back/Forward and `go`.
    // `pushState` and `replaceState` only write an entry; the browser API emits no `popstate` for them.
    // Ignore our own `go` calls so their already-reduced navigation is not applied a second time.
    const listen = (listener)=>{
        const onPopState = ()=>{
            // Popstates arrive in traversal order, and a later traversal may already be current.
            if (traversals.length > 0 && traversals.includes(window.navigation?.currentEntry?.key)) {
                traversals.shift();
                return;
            }
            if (pending.some((done)=>done.entryId === undefined || done.entryId === currentId())) {
                // This was triggered by `history.go(n)`, we shouldn't call the listener
                return;
            }
            listener(readChange());
        };
        window.addEventListener('popstate', onPopState);
        return ()=>window.removeEventListener('popstate', onPopState);
    };
    return {
        apply,
        listen
    };
}

//# sourceMappingURL=browserHistoryAdapter.js.map
