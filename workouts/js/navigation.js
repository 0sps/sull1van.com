// Shared logger tabs become deep links on Body, the editor and Progression.
(() => {
    const nav = document.getElementById('workoutNav');
    const page = document.body.dataset.workoutsPage;
    const selected = ({ app: 'workout', editor: 'plan' })[page] || page;
    const items = [
        ['workout', 'Today', 'M3 8v8m4-11v14m10-14v14m4-11v8M7 12h10'],
        ['plan', 'Plan', 'M5 5h14v16H5zM9 3v4m6-4v4M9 11h6m-6 4h4'],
        ['library', 'Library', 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
        ['history', 'History', 'M3 5v5h5M4 9a9 9 0 1 1 0 6M12 7v6l4 2'],
        ['progression', 'Progress', 'M3 18l6-7 4 3 8-10m-6 0h6v6', 'progression.html'],
        ['body', 'Body', 'M4 4h16v16H4zM8 10a4 4 0 1 1 8 0M12 10l2-3', 'body.html']
    ];
    nav.innerHTML = items.map(([key, label, path, pageUrl]) => {
        const tab = page === 'app' && !pageUrl;
        const tag = tab ? 'button' : 'a';
        const action = tab ? `data-tab="${key}"` : `href="${pageUrl || 'app.html#' + key}"`;
        const state = selected === key ? 'class="nav-tab active" aria-current="page"' : 'class="nav-tab"';
        return `<${tag} ${state} ${action}${page === 'app' && pageUrl ? ' data-admin-only hidden' : ''}>
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>${label}</${tag}>`;
    }).join('');
})();
