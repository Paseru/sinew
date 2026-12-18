(() => {
  const root = document.documentElement;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (!reducedMotion.matches) root.classList.add('js-motion');

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  const themeBtn = document.querySelector('[data-theme-toggle]');
  const themeLabel = document.querySelector('[data-theme-label]');

  function applyTheme(theme) {
    if (theme === 'light') {
      root.setAttribute('data-theme', 'light');
      if (metaTheme) metaTheme.setAttribute('content', '#ffffff');
      if (themeBtn) {
        themeBtn.setAttribute('aria-pressed', 'true');
        themeBtn.setAttribute('aria-label', 'Switch to dark theme');
      }
      if (themeLabel) themeLabel.textContent = 'Dark';
    } else {
      root.removeAttribute('data-theme');
      if (metaTheme) metaTheme.setAttribute('content', '#101211');
      if (themeBtn) {
        themeBtn.setAttribute('aria-pressed', 'false');
        themeBtn.setAttribute('aria-label', 'Switch to light theme');
      }
      if (themeLabel) themeLabel.textContent = 'Light';
    }
  }

  function toggleTheme(event) {
    const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    const rect = event?.currentTarget?.getBoundingClientRect?.();
    if (rect) {
      root.style.setProperty('--tx', `${Math.round(rect.left + rect.width / 2)}px`);
      root.style.setProperty('--ty', `${Math.round(rect.top + rect.height / 2)}px`);
    }
    if (document.startViewTransition && !reducedMotion.matches) {
      document.startViewTransition(() => applyTheme(next));
    } else {
      applyTheme(next);
    }
  }

  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

  // ---------- 1. Zero-Reflow Scroll Progress, Gliding Nav & IO Reveals ----------
  const progressBar = document.querySelector('[data-scroll-progress]');
  const motionItems = Array.from(document.querySelectorAll('[data-motion]'));
  const headerNav = document.querySelector('[data-header-nav]');
  const navIndicator = headerNav?.querySelector('.nav-indicator');
  const allNavLinks = Array.from(document.querySelectorAll('.header-nav a'));
  const navLinks = allNavLinks.filter(a => a.getAttribute('href')?.startsWith('#'));
  const chapterDots = Array.from(document.querySelectorAll('[data-chapter-dot]'));
  const trackedIds = ['fonctions', 'atelier', 'rlm', 'version', 'modeles', 'telecharger'];
  const trackedSections = trackedIds.map(id => document.getElementById(id)).filter(Boolean);

  let navHovered = false;
  function placeNavIndicator(link) {
    if (!navIndicator) return;
    if (!link) {
      navIndicator.classList.remove('is-visible');
      return;
    }
    navIndicator.style.width = `${link.offsetWidth}px`;
    navIndicator.style.transform = `translate3d(${link.offsetLeft}px, 0, 0)`;
    navIndicator.classList.add('is-visible');
  }

  function getActiveNavLink() {
    return allNavLinks.find(a => a.classList.contains('is-active') || a.getAttribute('aria-current') === 'page') || null;
  }

  if (headerNav && navIndicator) {
    allNavLinks.forEach(link => {
      link.addEventListener('pointerenter', () => { navHovered = true; placeNavIndicator(link); });
      link.addEventListener('focus', () => placeNavIndicator(link));
    });
    headerNav.addEventListener('pointerleave', () => {
      navHovered = false;
      placeNavIndicator(getActiveNavLink());
    });
    requestAnimationFrame(() => placeNavIndicator(getActiveNavLink()));
  }

  // Silky interruptible cubic-expo anchor glide (keeps wheel/trackpad 100% native 120Hz)
  let glideRaf = 0;
  function cancelGlide() {
    if (glideRaf) { cancelAnimationFrame(glideRaf); glideRaf = 0; }
  }
  window.addEventListener('wheel', cancelGlide, { passive: true });
  window.addEventListener('touchstart', cancelGlide, { passive: true });

  function glideToElement(el) {
    if (!el) return;
    cancelGlide();
    const headerOffset = 72;
    const targetY = Math.max(0, Math.min(cachedMaxScroll, el.offsetTop - headerOffset));
    if (reducedMotion.matches) {
      window.scrollTo(0, targetY);
      return;
    }
    const startY = window.scrollY;
    const delta = targetY - startY;
    if (Math.abs(delta) < 2) return;
    const duration = Math.min(620, Math.max(320, Math.abs(delta) * 0.22));
    const start = performance.now();

    function step(now) {
      const p = Math.min(1, (now - start) / duration);
      const eased = p === 1 ? 1 : 1 - Math.pow(2, -10 * p);
      window.scrollTo(0, startY + delta * eased);
      if (p < 1) {
        glideRaf = requestAnimationFrame(step);
      } else {
        glideRaf = 0;
      }
    }
    glideRaf = requestAnimationFrame(step);
  }

  document.querySelectorAll('a[href^="#"]').forEach(link => {
    link.addEventListener('click', e => {
      const hash = link.getAttribute('href');
      if (!hash || hash === '#') return;
      const dest = document.getElementById(hash.slice(1));
      if (!dest) return;
      e.preventDefault();
      if (history.replaceState) history.replaceState(null, '', hash);
      glideToElement(dest);
    });
  });

  if (motionItems.length) {
    if ('IntersectionObserver' in window && !reducedMotion.matches) {
      const io = new IntersectionObserver(entries => {
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) {
            entries[i].target.classList.add('is-shown');
            io.unobserve(entries[i].target);
          }
        }
      }, { rootMargin: '0px 0px 80px 0px', threshold: 0.01 });
      motionItems.forEach(el => io.observe(el));
    } else {
      motionItems.forEach(el => el.classList.add('is-shown'));
    }
  }

  let cachedMaxScroll = 1;
  let cachedVh = window.innerHeight;
  let cachedOffsets = [];
  let lastActiveId = '';

  function measureScrollMetrics() {
    cachedVh = window.innerHeight;
    cachedMaxScroll = Math.max(1, document.documentElement.scrollHeight - cachedVh);
    cachedOffsets = trackedSections.map(sec => ({ id: sec.id, top: sec.offsetTop }));
  }

  function syncScroll() {
    const sy = window.scrollY;
    if (progressBar) {
      const ratio = Math.min(1, Math.max(0, sy / cachedMaxScroll));
      progressBar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }

    if (cachedOffsets.length) {
      const mid = sy + cachedVh * 0.38;
      let currentId = cachedOffsets[0].id;
      for (let i = 0; i < cachedOffsets.length; i++) {
        if (cachedOffsets[i].top <= mid) currentId = cachedOffsets[i].id;
      }
      if (currentId !== lastActiveId) {
        lastActiveId = currentId;
        navLinks.forEach(a => a.classList.toggle('is-active', a.getAttribute('href') === `#${currentId}`));
        chapterDots.forEach(dot => dot.classList.toggle('is-active', dot.dataset.chapterDot === currentId));
        if (!navHovered) placeNavIndicator(getActiveNavLink());
      }
    }
  }

  let scrollTick = false;
  window.addEventListener('scroll', () => {
    if (!scrollTick) {
      scrollTick = true;
      requestAnimationFrame(() => { syncScroll(); scrollTick = false; });
    }
  }, { passive: true });

  let resizeTick = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTick);
    resizeTick = window.setTimeout(() => {
      measureScrollMetrics();
      syncScroll();
      if (!navHovered) placeNavIndicator(getActiveNavLink());
    }, 90);
  }, { passive: true });

  measureScrollMetrics();
  syncScroll();

  // ---------- 2. Magnetic Buttons ----------
  if (!reducedMotion.matches && window.matchMedia('(pointer: fine)').matches) {
    document.querySelectorAll('[data-magnetic]').forEach(btn => {
      btn.addEventListener('pointermove', e => {
        const r = btn.getBoundingClientRect();
        const x = (e.clientX - r.left - r.width / 2) * 0.16;
        const y = (e.clientY - r.top - r.height / 2) * 0.22;
        btn.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
      });
      btn.addEventListener('pointerleave', () => { btn.style.transform = ''; });
    });
  }

  // ---------- 3. Mobile Drawer ----------
  const menuBtn = document.querySelector('[data-menu-toggle]');
  const drawer = document.querySelector('[data-mobile-drawer]');
  if (menuBtn && drawer) {
    menuBtn.addEventListener('click', () => {
      const open = drawer.classList.toggle('is-open');
      menuBtn.setAttribute('aria-expanded', String(open));
    });
    drawer.querySelectorAll('a').forEach(a => a.addEventListener('click', () => {
      drawer.classList.remove('is-open');
      menuBtn.setAttribute('aria-expanded', 'false');
    }));
  }

  // ---------- 4. Sliding Tablists ----------
  function initTablist(selector, onChange) {
    const list = document.querySelector(selector);
    if (!list) return;
    const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
    const indicator = list.querySelector('.tab-indicator');

    function moveIndicator(tab) {
      if (!indicator || !tab) return;
      indicator.style.width = `${tab.offsetWidth}px`;
      indicator.style.transform = `translateX(${tab.offsetLeft - 3}px)`;
    }

    function select(tab, focus = false) {
      tabs.forEach(t => {
        const active = t === tab;
        t.setAttribute('aria-selected', String(active));
        t.tabIndex = active ? 0 : -1;
        const panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) panel.hidden = !active;
      });
      moveIndicator(tab);
      if (focus) tab.focus();
      if (onChange) onChange(tab);
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => select(tab));
      tab.addEventListener('keydown', e => {
        let next = null;
        if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
        if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
        if (e.key === 'Home') next = 0;
        if (e.key === 'End') next = tabs.length - 1;
        if (next !== null) { e.preventDefault(); select(tabs[next], true); }
      });
    });

    const initial = tabs.find(t => t.getAttribute('aria-selected') === 'true') || tabs[0];
    requestAnimationFrame(() => moveIndicator(initial));
    window.addEventListener('resize', () => {
      const active = tabs.find(t => t.getAttribute('aria-selected') === 'true') || tabs[0];
      moveIndicator(active);
    });
  }

  // ---------- 5. Playable Workbench ----------
  const wbBranch = document.querySelector('[data-wb-branch]');
  const wbContext = document.querySelector('[data-wb-context]');
  initTablist('[data-wb-tabs]', tab => {
    if (wbBranch && tab.dataset.branch) wbBranch.textContent = tab.dataset.branch;
    if (wbContext && tab.dataset.context) wbContext.textContent = tab.dataset.context;
  });

  const replayBtn = document.querySelector('[data-replay-agent]');
  const traceSteps = Array.from(document.querySelectorAll('[data-trace-step]'));
  const diffLines = Array.from(document.querySelectorAll('[data-diff-line]'));
  let replayTimers = [];

  if (replayBtn && traceSteps.length) {
    replayBtn.addEventListener('click', () => {
      replayTimers.forEach(clearTimeout);
      replayTimers = [];
      replayBtn.disabled = true;
      window.ClaakeScenes?.pulse?.();

      traceSteps.forEach(li => {
        li.classList.remove('is-running');
        li.classList.add('is-waiting');
        const st = li.querySelector('.trace-state');
        if (st) st.textContent = 'waiting';
      });
      diffLines.forEach(l => l.classList.add('is-pending'));

      traceSteps.forEach((li, idx) => {
        replayTimers.push(window.setTimeout(() => {
          li.classList.remove('is-waiting');
          li.classList.add('is-running');
          const st = li.querySelector('.trace-state');
          if (st) st.textContent = 'running';
          if (idx === 2) {
            diffLines.forEach((l, di) => {
              replayTimers.push(window.setTimeout(() => l.classList.remove('is-pending'), di * 65));
            });
          }
        }, idx * 420));

        replayTimers.push(window.setTimeout(() => {
          li.classList.remove('is-running');
          const st = li.querySelector('.trace-state');
          if (st) st.textContent = li.dataset.doneLabel || 'done';
          if (idx === traceSteps.length - 1) replayBtn.disabled = false;
        }, idx * 420 + 320));
      });
    });
  }

  const toolSwitches = Array.from(document.querySelectorAll('[data-tool-switch]'));
  const toolSummary = document.querySelector('[data-tool-summary]');
  const mdPolicy = document.querySelector('[data-md-policy]');

  function syncTools() {
    const active = [];
    toolSwitches.forEach(sw => {
      const on = sw.getAttribute('aria-checked') === 'true';
      sw.closest('.tool-item')?.classList.toggle('is-off', !on);
      if (on) active.push(sw.dataset.toolName);
    });
    if (toolSummary) toolSummary.textContent = `${active.length} of ${toolSwitches.length} tools active`;
    if (mdPolicy) {
      mdPolicy.textContent = `# Project policy\n\nActive tools: ${active.length ? active.join(', ') : 'none'}\n\n- Require approval before SQL writes\n- Protect the Google Chrome profile\n- Keep diffs visible before merging`;
    }
  }

  if (toolSwitches.length) {
    toolSwitches.forEach(sw => sw.addEventListener('click', () => {
      sw.setAttribute('aria-checked', String(sw.getAttribute('aria-checked') !== 'true'));
      syncTools();
    }));
    syncTools();
  }

  // ---------- 6. RLM Prime Interactive WebGL Vortex Deck ----------
  const rlmTurnBtn = document.querySelector('[data-rlm-turn]');
  const rlmCompactBtn = document.querySelector('[data-rlm-compact]');
  const rlmMeter = document.querySelector('[data-rlm-meter]');
  const rlmReadout = document.querySelector('[data-rlm-readout]');
  let rlmTokens = 44000;

  function renderRlm(note, tone = '') {
    const pct = Math.min(100, Math.round((rlmTokens / 128000) * 100));
    if (rlmMeter) {
      rlmMeter.style.width = `${pct}%`;
      rlmMeter.classList.toggle('is-warn', pct >= 82);
    }
    if (rlmReadout) {
      rlmReadout.textContent = note;
      rlmReadout.className = `deck-readout${tone ? ' ' + tone : ''}`;
    }
  }

  if (rlmTurnBtn && rlmCompactBtn) {
    rlmTurnBtn.addEventListener('click', () => {
      window.ClaakeScenes?.rlmTurn?.();
      rlmTokens = Math.min(126000, rlmTokens + 26000);
      if (rlmTokens >= 112000) {
        renderRlm(`${rlmTokens.toLocaleString('en-US')} / 128,000 tokens — ready to compact`, 'is-cedar');
      } else {
        renderRlm(`Python turn executed — variables kept in memory (${rlmTokens.toLocaleString('en-US')} tokens)`, 'is-emerald');
      }
    });

    rlmCompactBtn.addEventListener('click', () => {
      window.ClaakeScenes?.rlmCompact?.();
      rlmTokens = 32000;
      renderRlm('Compaction complete — 32,000 active tokens, Python state preserved', 'is-emerald');
    });
  }

  // ---------- 7. SQL Guard Interactive WebGL Lock Deck ----------
  const vaultSelectBtn = document.querySelector('[data-vault-select]');
  const vaultUpdateBtn = document.querySelector('[data-vault-update]');
  const vaultApproveRow = document.querySelector('[data-vault-approve]');
  const vaultAllowBtn = document.querySelector('[data-vault-allow]');
  const vaultDenyBtn = document.querySelector('[data-vault-deny]');
  const vaultReadout = document.querySelector('[data-vault-readout]');

  function setVaultReadout(text, tone = '') {
    if (!vaultReadout) return;
    vaultReadout.textContent = text;
    vaultReadout.className = `deck-readout${tone ? ' ' + tone : ''}`;
  }

  if (vaultSelectBtn && vaultUpdateBtn) {
    vaultSelectBtn.addEventListener('click', () => {
      if (vaultApproveRow) vaultApproveRow.hidden = true;
      window.ClaakeScenes?.vaultMode?.('read');
      setVaultReadout('SELECT executed in rolled-back READ ONLY transaction — 14 rows read', 'is-emerald');
    });

    vaultUpdateBtn.addEventListener('click', () => {
      if (vaultApproveRow) vaultApproveRow.hidden = false;
      window.ClaakeScenes?.vaultMode?.('locked');
      setVaultReadout('Lock engaged — UPDATE invoices SET status = \'archived\' awaits your approval', 'is-cedar');
    });

    vaultAllowBtn?.addEventListener('click', () => {
      if (vaultApproveRow) vaultApproveRow.hidden = true;
      window.ClaakeScenes?.vaultMode?.('unlocked');
      setVaultReadout('Write approved — 1 row updated, guard re-locked', 'is-emerald');
    });

    vaultDenyBtn?.addEventListener('click', () => {
      if (vaultApproveRow) vaultApproveRow.hidden = true;
      window.ClaakeScenes?.vaultMode?.('denied');
      setVaultReadout('Write denied — transaction rolled back, no data changed', 'is-danger');
    });
  }

  // ---------- 8. Provider Filter & OS Detection ----------
  const filterBtns = Array.from(document.querySelectorAll('[data-provider-filter]'));
  const providerNames = Array.from(document.querySelectorAll('[data-provider-name]'));
  filterBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.providerFilter;
      filterBtns.forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      providerNames.forEach(el => el.classList.toggle('is-dimmed', mode === 'rlm' && el.dataset.rlm !== 'yes'));
    });
  });

  const ua = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  const os = ua.includes('mac') ? 'macos' : ua.includes('win') ? 'windows' : ua.includes('linux') ? 'linux' : null;
  const downloads = {
    macos:   { label: 'Download for macOS',   url: 'https://github.com/WilliamPeynichou/ClaakeCode/releases/latest/download/Claake_Code_universal.dmg' },
    windows: { label: 'Download for Windows', url: 'https://github.com/WilliamPeynichou/ClaakeCode/releases/latest/download/Claake_Code_x64-setup.exe' },
    linux:   { label: 'Download for Linux',   url: 'https://github.com/WilliamPeynichou/ClaakeCode/releases/latest/download/Claake_Code_amd64.AppImage' },
  };
  if (os && downloads[os]) {
    document.querySelectorAll('[data-os-cta]').forEach(el => {
      el.textContent = downloads[os].label;
      if (el.getAttribute('href')?.startsWith('https://')) el.setAttribute('href', downloads[os].url);
    });
    document.querySelector(`[data-os-link="${os}"]`)?.classList.add('is-detected');
  }

  // ---------- 9. Claake Rat Bundle Tabs & Caliper Inspector ----------
  initTablist('[data-fiche-tabs]');
  const ratReadout = document.querySelector('[data-rat-readout]');
  const ratTargets = Array.from(document.querySelectorAll('[data-rat-target]'));
  const ratSpecs = {
    header: 'Element: header.site-header\nLayout: 3-column centered grid\nSurface: frosted #ffffff, 1px hairline\nOutput: resume.md + details/structure.md',
    title: 'Element: h1.hero-title\nFont: Hanken Grotesk 700, -0.048em\nSize: clamp(3.15rem, 8.2vw, 6.75rem)\nOutput: details/tokens.md',
    action: 'Element: a.btn-primary\nAccent: Claaky green #2f9e5e on #ffffff\nCapture: images/capture.png + svg/',
  };
  if (ratReadout && ratTargets.length) {
    ratTargets.forEach(t => {
      const inspect = () => {
        ratTargets.forEach(el => el.classList.toggle('is-inspected', el === t));
        ratReadout.textContent = ratSpecs[t.dataset.ratTarget] || '';
      };
      t.addEventListener('pointerenter', inspect);
      t.addEventListener('click', inspect);
    });
  }

  // ---------- 10. Command Palette (⌘K / Ctrl+K) ----------
  const cmdDialog = document.getElementById('command-palette');
  const cmdInput = document.querySelector('[data-cmd-input]');
  const cmdList = document.querySelector('[data-cmd-list]');
  const cmdOpenBtn = document.querySelector('[data-cmd-open]');

  if (cmdDialog && cmdInput && cmdList) {
    const isHome = Boolean(document.getElementById('atelier'));
    const go = hash => {
      if (isHome) {
        glideToElement(document.querySelector(hash));
      } else {
        window.location.href = `/${hash}`;
      }
    };

    const actions = [
      { label: 'Download Claake Code 0.6.10', hint: 'Section', run: () => go('#telecharger') },
      { label: 'Workshop & diffs', hint: 'Workshop', run: () => go('#atelier') },
      { label: 'RLM Prime — persistent memory', hint: 'RLM Prime', run: () => go('#rlm') },
      { label: 'SQL Guard 0.6.7', hint: 'SQL Guard', run: () => go('#version') },
      { label: 'Models & API keys', hint: 'Models', run: () => go('#modeles') },
      { label: 'Explore Claake Rat', hint: 'Page', run: () => { window.location.href = '/claake-rat'; } },
      { label: 'Toggle Light / Dark theme', hint: 'Theme', run: () => toggleTheme() },
      { label: 'Source code on GitHub', hint: 'External', run: () => { window.location.href = 'https://github.com/WilliamPeynichou/ClaakeCode'; } },
    ];

    let selectedIdx = 0;
    let filtered = actions.slice();

    function renderList() {
      const q = cmdInput.value.trim().toLowerCase();
      filtered = actions.filter(a => a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q));
      selectedIdx = Math.min(selectedIdx, Math.max(0, filtered.length - 1));
      cmdList.innerHTML = filtered.map((a, i) =>
        `<li><button type="button" class="${i === selectedIdx ? 'is-selected' : ''}" data-cmd-idx="${i}"><span>${a.label}</span><span class="cmd-hint">${a.hint}</span></button></li>`
      ).join('');
      cmdList.querySelectorAll('[data-cmd-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = filtered[Number(btn.dataset.cmdIdx)];
          cmdDialog.close();
          item?.run();
        });
      });
    }

    function openCmd() {
      cmdInput.value = '';
      selectedIdx = 0;
      renderList();
      if (!cmdDialog.open) cmdDialog.showModal();
      cmdInput.focus();
    }

    cmdOpenBtn?.addEventListener('click', openCmd);
    cmdInput.addEventListener('input', () => { selectedIdx = 0; renderList(); });
    cmdInput.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' && filtered.length) { e.preventDefault(); selectedIdx = (selectedIdx + 1) % filtered.length; renderList(); }
      else if (e.key === 'ArrowUp' && filtered.length) { e.preventDefault(); selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length; renderList(); }
      else if (e.key === 'Enter' && filtered[selectedIdx]) { e.preventDefault(); const item = filtered[selectedIdx]; cmdDialog.close(); item.run(); }
    });
    cmdDialog.addEventListener('click', e => { if (e.target === cmdDialog) cmdDialog.close(); });
    window.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (cmdDialog.open) cmdDialog.close();
        else openCmd();
      }
    });
  }
})();
