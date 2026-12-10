(function () {
    function initSwitcher(root) {
        if (!root || root.getAttribute('data-mtp-init') === '1') return;
        root.setAttribute('data-mtp-init', '1');

        var currentHost = (window.location.hostname || '').toLowerCase();
        var currentPath = (window.location.pathname || '/') + (window.location.search || '') + (window.location.hash || '');
        var links = root.querySelectorAll('a[data-mtp-host]');
        var activeLink = null;

        for (var i = 0; i < links.length; i++) {
            var link = links[i];
            var targetHost = (link.getAttribute('data-mtp-host') || '').toLowerCase();
            var proto = link.getAttribute('data-mtp-proto') || window.location.protocol.replace(':', '') || 'https';
            if (targetHost) {
                link.setAttribute('href', proto + '://' + targetHost + currentPath);
            }
            if (targetHost && targetHost === currentHost) {
                link.classList.add('mtp-active');
                link.setAttribute('aria-current', 'true');
                activeLink = link;
            } else {
                link.classList.remove('mtp-active');
                link.removeAttribute('aria-current');
            }
        }

        // Update dropdown trigger button with detected active language
        var btn = root.querySelector('.mtp-dropdown-btn');
        if (btn) {
            if (activeLink) {
                var btnImg = btn.querySelector('.mtp-flag');
                var btnLabel = btn.querySelector('.mtp-current-label');
                var activeImg = activeLink.querySelector('.mtp-flag');
                var activeName = activeLink.getAttribute('data-mtp-name') || '';
                if (btnImg && activeImg) {
                    btnImg.src = activeImg.src;
                    btnImg.alt = activeName;
                }
                if (btnLabel && activeName) {
                    btnLabel.textContent = activeName;
                }
            }

            btn.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                var isOpen = root.classList.toggle('mtp-open');
                btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
            });

            document.addEventListener('click', function (e) {
                if (!root.contains(e.target)) {
                    root.classList.remove('mtp-open');
                    btn.setAttribute('aria-expanded', 'false');
                }
            });

            document.addEventListener('keydown', function (e) {
                if (e.key === 'Escape') {
                    root.classList.remove('mtp-open');
                    btn.setAttribute('aria-expanded', 'false');
                }
            });
        }
    }

    function boot() {
        var nodes = document.querySelectorAll('.mtp-switcher');
        for (var i = 0; i < nodes.length; i++) {
            initSwitcher(nodes[i]);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
