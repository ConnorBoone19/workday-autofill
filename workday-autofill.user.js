// ==UserScript==
// @name         Workday Education/Experience Autofill
// @namespace    connor-resume-tailor
// @version      1.18.0
// @description  Fills Workday's Education and Work Experience sections from a local config, on manual click only. No CAPTCHA/submit automation.
// @author       connorboone01
// @match        *://*.myworkdayjobs.com/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function() {
'use strict';

// ============================================================================
// ---- SECTION: CONFIG ----
// Edit RESUME_DATA below for each application. FIXME placeholders are skipped
// automatically so the values remain as literal placeholders you fill by hand.
// ============================================================================

const RESUME_DATA = {
  education: [
    {
      institution: "State University",      // must match a real Workday lookup result
      degree: "Bachelor of Science",        // maps to Workday's degree LEVEL dropdown
      fieldOfStudy: "Mechanical Engineering",
      from: "08/2021",                      // MM/YYYY
      to: "05/2025",
      gpa: "3.4"                            // omit or delete if you'd rather not list it
    }
    // Add more entries here (most recent first). Any number is fine — the script
    // reuses existing panels and clicks "Add" only for the extras it needs.
  ],
  experience: [
    {
      jobTitle: "Engineering Intern",
      company: "Example Manufacturing Co.",
      location: "Denver, CO",
      from: "06/2024",
      to: "08/2024",
      currentlyWorkHere: false,             // true => "to" is ignored
      description: "Describe the work in your own words. This goes into Workday's role-description box verbatim."
    },
    {
      jobTitle: "Shift Lead",
      company: "Campus Dining Services",
      location: "Fort Collins, CO",
      from: "09/2022",
      to: "05/2024",
      currentlyWorkHere: false,
      description: "Non-engineering jobs are fine — Workday just wants the history."
    }
  ]
};

// ============================================================================
// ---- SECTION: WORKDAY FIELD CONSTANTS ----
// Field lookup itself is done by Workday's own stable data-automation-id /
// data-fkit-id attributes (see the PANEL/FIELD HELPERS section below), not by
// guessing at visible label text — verified against a real saved Workday
// application page. These are Workday's shared component-library ids, so
// they should hold across employers, not just one tenant.
// ============================================================================

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

/** Given "MM/YYYY", return candidate texts to try against a month dropdown, in order. */
function monthCandidates(mm) {
  var idx = parseInt(mm, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx > 11) return [mm];
  return [MONTH_NAMES[idx], MONTH_NAMES[idx].slice(0, 3), mm];
}

/** Given a raw degree string like "Master of Science", return candidate degree-LEVEL
 *  texts to try — Workday's Degree field is almost always a level dropdown
 *  ("Master's Degree", "Bachelor's Degree", ...), not the specific title. */
function degreeCandidates(rawDegree) {
  var d = normalizeText(rawDegree);
  var candidates = [rawDegree];
  if (d.indexOf('master') !== -1) {
    candidates.push("Master's Degree", "Masters Degree", "Master's", "Masters", "Master");
  } else if (d.indexOf('bachelor') !== -1) {
    candidates.push("Bachelor's Degree", "Bachelors Degree", "Bachelor's", "Bachelors", "Bachelor");
  } else if (d.indexOf('phd') !== -1 || d.indexOf('doctor') !== -1) {
    candidates.push("Doctorate", "PhD", "Doctoral Degree");
  } else if (d.indexOf('associate') !== -1) {
    candidates.push("Associate's Degree", "Associates Degree", "Associate's", "Associates", "Associate");
  } else if (d.indexOf('high school') !== -1 || d.indexOf('diploma') !== -1 || d.indexOf('ged') !== -1) {
    // Workday tenants word this one inconsistently; try the common variants.
    candidates.push("High School Diploma", "High School", "GED", "Secondary School");
  }
  return candidates;
}

// ============================================================================
// ---- SECTION: DOM UTILITIES ----
// ============================================================================

/** Normalize text for comparisons: trim, lowercase, collapse whitespace. */
function normalizeText(str) {
  if (!str) return '';
  return str.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * React-safe input value setter.
 * Uses native property descriptor setter + dispatches input/change events.
 * Handles both <input> and <textarea> elements.
 */
function setNativeInputValue(inputEl, value) {
  if (!inputEl) return;

  var tag = inputEl.tagName ? inputEl.tagName.toLowerCase() : '';
  var proto;

  if (tag === 'textarea') {
    proto = window.HTMLTextAreaElement.prototype;
  } else {
    // Default to HTMLInputElement for <input> and anything else
    proto = window.HTMLInputElement.prototype;
  }

  var nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value');
  if (nativeSetter && nativeSetter.set) {
    nativeSetter.set.call(inputEl, value);
  } else {
    // Fallback: just set the property directly
    inputEl.value = value;
  }

  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
}

/** True if el belongs to a field's "currently selected pills" list — never
 *  the open suggestions/results dropdown. data-automation-id="selectedItemList"
 *  is Workday's list of CURRENTLY SELECTED pills; matching it by accident (an
 *  unscoped [role="listbox"]/[role="option"] query does) is what made earlier
 *  versions land on a real but wrong, option-less list. Shared by
 *  selectDropdownOption's own option-matching logic and the cross-field
 *  settle-barrier below. */
function isSelectedItemList(el) {
  return !!(el && el.closest && el.closest('[data-automation-id="selectedItemList"]'));
}

/** The portal host of an OPEN Workday multiselect results panel, if el is
 *  inside one (else null). Verified across every saved snapshot: a
 *  [data-associated-widget] host exists in the DOM ONLY while that specific
 *  multiselect's results panel is open — 0 hosts on the pristine page
 *  (workday2.htm), on mid_cornell.htm, on 7.htm, and on 4.htm/5.htm (where
 *  only Degree's own, non-multiselect popper was open), but exactly 3 hosts
 *  on 3.htm/6.htm, the snapshots where 3 panels were stuck open at once.
 *  Its data-associated-widget value is the OWNING field's multiselect uuid
 *  (matching that field's data-uxi-multiselect-id), which is what makes
 *  per-field panel scoping possible at all — see panelAllowed() below. */
function associatedPanelHost(el) {
  return (el && el.closest) ? el.closest('[data-associated-widget]') : null;
}

/**
 * Doc-wide: is there currently ANY open results panel left over from a
 * dropdown that hasn't been closed? Excludes selectedItemList (the pill
 * list, not a dropdown). This has to be document-wide, not scoped to one
 * field's own data-fkit-id wrapper: Workday renders these results panels via
 * portals outside the field's own DOM subtree (Degree's popup carries
 * data-popper-placement and lives separately from its data-fkit-id wrapper).
 * Used as the settle-barrier between fields below.
 */
function findOpenResultsPanel() {
  // Check portaled multiselect panels by their HOST first, with no
  // dependence on [role="option"] rows being currently rendered: these
  // result lists are react-virtualized and can transiently have zero rows
  // mounted, which would otherwise make this report "nothing open" for a
  // panel that is very much open — and closeAnyOpenDropdown() would then
  // return success without closing anything, leaving that panel to be
  // picked up later by an unrelated field.
  var hosts = document.querySelectorAll('[data-associated-widget]');
  for (var h = 0; h < hosts.length; h++) {
    if (hosts[h].querySelector('[data-uxi-widget-type="multiselectlist"], [role="option"]')) return hosts[h];
  }
  var candidates = document.querySelectorAll('[role="listbox"], [role="menu"]');
  for (var c = 0; c < candidates.length; c++) {
    var cand = candidates[c];
    if (isSelectedItemList(cand)) continue;
    if (cand.querySelectorAll('[role="option"]').length > 0) return cand;
  }
  return null;
}

/**
 * Click a dropdown/combobox trigger, then wait for a listbox to appear and
 * select the option matching optionText. If typeahead is true, also type
 * optionText into the trigger input before waiting for filtered options.
 * Returns true/false for success; never throws.
 *
 * Before doing anything else, this also acts as a settle-barrier: it
 * actively waits for any results panel left open by a PREVIOUS field's call
 * to be confirmed gone (see findOpenResultsPanel/closeAnyOpenDropdown below)
 * — a live run showed a single fire-and-forget close call on each field's
 * own way out wasn't sufficient by itself; multiple fields' panels ended up
 * open simultaneously by the end of a real run despite that.
 */
async function selectDropdownOption(triggerEl, optionText, opts) {
  opts = opts || {};
  var typeahead = opts.typeahead === true;

  if (!triggerEl || !optionText) return false;

  try {
    // No `view: window` here on purpose — confirmed via a live console error
    // that Firefox's userscript sandbox throws
    // "MouseEvent constructor: 'view' member of UIEventInit does not
    // implement interface Window" for that property, silently aborting
    // every mouse-based selection attempt via the outer catch. `view` isn't
    // required for the dispatched event to work; just omit it.
    var mouseOpts = { bubbles: true, cancelable: true };
    var wrapper = triggerEl.closest('[data-fkit-id]') || triggerEl;
    var normWanted = normalizeText(optionText);
    // The element closeAnyOpenDropdown() should target on the way out —
    // starts as triggerEl, narrows to the real typeahead input once resolved
    // below, so cleanup always targets the specific control this call used.
    var closeTarget = triggerEl;

    // Settle barrier: don't start interacting with THIS field until any
    // results panel left over from a PREVIOUS field is confirmed gone.
    // Evidence: v1.12.0 already called closeAnyOpenDropdown() on every exit,
    // scoped to the specific field just used — and a live run STILL showed
    // multiple fields' panels open simultaneously by the end (entry 2's
    // Degree popup and Field of Study's unfiltered list both stuck open at
    // once). A single fire-and-forget close on the way OUT isn't enough on
    // its own; actively wait/retry on the way IN too.
    if (findOpenResultsPanel()) {
      await closeAnyOpenDropdown(null);
    }

    // Reads whatever is currently committed for this field: a pill (multiselect
    // fields like School/Field of Study) or button text (Degree-style combobox).
    // Returns null if nothing is selected yet, or an object describing what is.
    function readSelectionState() {
      var pillList = wrapper.querySelector('[data-automation-id="selectedItemList"]');
      if (pillList) {
        var pill = pillList.querySelector('[data-automation-id="selectedItem"]');
        if (!pill) return null;
        return { el: pill, text: normalizeText(pill.getAttribute('title') || pill.textContent), kind: 'pill' };
      }
      var btn = wrapper.querySelector('button[aria-haspopup="listbox"]');
      if (btn) {
        var t = normalizeText(btn.textContent);
        if (!t || t === 'select one') return null;
        return { el: btn, text: t, kind: 'button' };
      }
      // Neither marker exists yet. This is NOT a special "unrecognized
      // widget, trust the click" case — it's the NORMAL state of a pristine,
      // never-yet-interacted-with multiselect field. Confirmed directly
      // against a saved, untouched Workday page (workday2.htm): its 4 live
      // multiselectInputContainer widgets have ZERO selectedItemList
      // elements anywhere in the DOM until the field has actually been
      // searched/selected at least once — Workday only mounts that
      // container lazily. Returning null here (not a truthy sentinel) is
      // what makes waitFor() below keep polling for the real markup to show
      // up, instead of resolving instantly on the very first, pre-render
      // check and reporting false success. That instant-false-success was
      // confirmed as the mechanism behind two of this round's false
      // positives: Field of Study left with a full unfiltered list open
      // (nothing filtered/selected), and MSU Institution left with real
      // search results on screen but nothing clicked — both returned true
      // from this function with no error logged.
      return null;
    }

    // 'correct' | 'wrong' | null (nothing selected). A live saved page showed
    // this field can auto-commit a selection that ISN'T the one we asked for
    // (typed a university name and Workday auto-committed a DIFFERENT school whose
    // name shares the same first word)
    // — so "something got selected" is not the same as "the right thing did."
    function evaluate(state) {
      if (!state) return null;
      return (state.text && state.text.indexOf(normWanted) !== -1) ? 'correct' : 'wrong';
    }

    async function waitAndEvaluate(timeout) {
      var state = await waitFor(function() {
        return readSelectionState();
      }, { timeout: timeout || 1500, interval: 100 });
      return { state: state, verdict: evaluate(state) };
    }

    // A wrong-but-real selection is worse than none — it's incorrect data
    // silently sitting in the application. Remove it rather than leave it.
    async function cleanupWrong(state) {
      if (state && state.kind === 'pill' && state.el) {
        var delCharm = state.el.querySelector('[data-automation-id="DELETE_charm"]');
        if (delCharm) {
          delCharm.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
          delCharm.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
          delCharm.click();
          console.warn('[WD-Autofill] Selected the wrong option for "' + optionText + '" (got "' + state.text + '") — removed it to avoid leaving incorrect data; select manually.');
          return;
        }
      }
      console.warn('[WD-Autofill] Selected the wrong option for "' + optionText + '" (got "' + (state && state.text) + '") and could not remove it automatically — CHECK AND FIX MANUALLY.');
    }

    // Preflight: if this field ALREADY has something selected before we even
    // start (e.g. leftover from an earlier run against this same live page —
    // these are real Workday sessions, typically re-tested against repeatedly),
    // and it's wrong, clear it out BEFORE attempting the real search. Without
    // this, a stale pre-existing pill races the real typed search:
    // waitAndEvaluate's waitFor() checks its condition SYNCHRONOUSLY on the
    // very first call, before any real network round-trip can possibly
    // resolve — confirmed live: entry 1's school field already had a stale pill
    // left in it from a previous run, which got judged wrong and deleted
    // almost instantly (correct instinct), but that consumed the one
    // wrong-handling pass before the real search for THIS entry (proven to have
    // actually fired, via the CSP report-only network log) ever got a
    // chance to land, so the field was left blank instead of corrected.
    var preState = readSelectionState();
    if (preState && evaluate(preState) === 'wrong') {
      await cleanupWrong(preState);
      await waitFor(function() { return readSelectionState() ? null : true; }, { timeout: 1500, interval: 100 });
    }

    var typeInput = null;
    if (typeahead) {
      typeInput = triggerEl.tagName.toLowerCase() === 'input' ? triggerEl : triggerEl.querySelector('input');
      if (typeInput) {
        closeTarget = typeInput;
        // v1.12.0 called typeInput.focus() here BEFORE setting the value, as
        // a defensive measure against a previous field's still-open input
        // holding focus. That focus() call was the ONLY code change to this
        // path between v1.11.0 (Field of Study worked correctly here) and
        // v1.12.0 (same field regressed to showing the full unfiltered list,
        // nothing filtered) — removed. setNativeInputValue() below uses the
        // native property setter + dispatches input/change directly on
        // typeInput, which React's controlled-input handling picks up
        // regardless of whether the element currently has DOM focus, so
        // focusing first was never functionally required for the value to
        // register. Focusing an EMPTY multiselect search input first risked
        // triggering Workday's own "browse everything" unfiltered listbox as
        // a side effect, racing with (or short-circuiting) the real
        // typed-and-Entered search that follows. The actual fix for "a
        // previous field's input might still be open/focused" is the settle
        // barrier above (wait for any stray results panel to be confirmed
        // gone before this field starts at all), not a blind focus() call.
        setNativeInputValue(typeInput, optionText);

        // Confirmed via a live saved page: this search only runs on Enter —
        // typing alone never opens/filters results. Give the debounce a beat,
        // then submit. Enter can also commit a selection directly (also
        // confirmed live), so check for that before assuming there's still a
        // dropdown open to click into.
        await new Promise(function(r) { setTimeout(r, 600); });
        var enterOpts = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 };
        typeInput.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
        typeInput.dispatchEvent(new KeyboardEvent('keyup', enterOpts));

        // Widened from 1800ms: the CSP Report-Only console warnings prove
        // this really does fire a server-side XHR (e.g. "schools?search=...",
        // "fieldsOfStudy?search=..."), so this wait is genuinely network-
        // bound, not just a JS debounce — a short fixed window can easily
        // undershoot real round-trip time. This is a modest, evidence-
        // motivated safety margin, not the primary fix for the false-
        // positive bug (that's the readSelectionState() change above) — if
        // the real commit still takes longer than this, the code correctly
        // falls through to the click-based path below rather than lying
        // about success, same as it always could.
        var afterEnter = await waitAndEvaluate(3000);
        if (afterEnter.verdict === 'correct') {
          // A live screenshot proved this can leave its OWN results panel
          // open even on a real, correct commit (Workday's own multi-select-
          // style UX for fields like Field of Study) — that leftover panel
          // is exactly what leaked into a later field's search. Always close
          // it before returning, success included.
          await closeAnyOpenDropdown(closeTarget);
          return true;
        }
        if (afterEnter.verdict === 'wrong') {
          await cleanupWrong(afterEnter.state);
          // fall through to the click-based path in case a real results
          // dropdown is still open to pick the right option from.
        }
      }
    }

    // Is this field one of Workday's portaled multiselect widgets (School,
    // Field of Study) as opposed to a plain button-combobox (Degree)? Their
    // real results panel is ALWAYS portaled under a [data-associated-widget]
    // host; Degree's Popper popup has no such host at all (confirmed: 4.htm
    // and 5.htm have Degree's 27-option popup open and ZERO assoc hosts).
    function isMultiselectField() {
      return !!wrapper.querySelector('[data-automation-id="multiselectInputContainer"], ' +
        '[data-automation-id="multiSelectContainer"], [data-automation-id="selectedItemList"], ' +
        'input[data-automation-id="searchBox"]');
    }

    // EVERY multiselect uuid currently present inside THIS field's own
    // data-fkit-id wrapper (e.g. everything under "education-17--school"),
    // resolved LAZILY on each poll rather than once up front.
    //
    // Returning a set rather than one "the" id is deliberate. Workday
    // remounts a multiselect with a DIFFERENT uuid depending on its state:
    // in 3.htm, education-6--school sits in closed/pill state carrying
    // 07633b7a, while the three OPEN panels' hosts are c05e570d / 8de4d89a /
    // 76b65270 — i.e. a closed field's uuid matches no open panel at all, and
    // the open-state uuid appears on the inline input only once it has become
    // a data-automation-id="searchBox". Committing to a single source would
    // therefore risk resolving a stale closed-state id and rejecting the
    // field's OWN panel.
    //
    // Collecting them all is safe precisely because the DOM is partitioned
    // the right way: each field's fkit wrapper contains only that field's own
    // widget ids (verified per-field across 3.htm/6.htm/mid_cornell.htm),
    // and only the results panel itself is portaled out to a shared host.
    // So no uuid gathered here can ever belong to a different field, and
    // matching a panel against any of them cannot cross-contaminate.
    function widgetIdsForField() {
      var ids = [];
      function add(v) { if (v && ids.indexOf(v) === -1) ids.push(v); }
      // Preferred: the open-state searchBox, whose uuid is what the portal
      // host actually carries.
      var searchBox = wrapper.querySelector('input[data-automation-id="searchBox"]');
      if (searchBox) add(searchBox.getAttribute('data-uxi-multiselect-id'));
      if (typeInput && typeInput.getAttribute) add(typeInput.getAttribute('data-uxi-multiselect-id'));
      if (triggerEl.getAttribute) add(triggerEl.getAttribute('data-uxi-multiselect-id'));
      var tagged = wrapper.querySelectorAll('[data-uxi-multiselect-id]');
      for (var t = 0; t < tagged.length; t++) add(tagged[t].getAttribute('data-uxi-multiselect-id'));
      var container = wrapper.querySelector('[data-automation-id="multiSelectContainer"]');
      if (container && container.id) add(container.id);
      return ids;
    }

    // Does this candidate panel actually BELONG to the field we're filling?
    // This is the fix for a live failure that no amount of close-on-exit
    // cleanup could prevent: entry 2's School search fell through to this
    // click path while entry 1's Field of Study panel was still open, and the
    // doc-wide query below happily returned that FoS panel — logging
    // 'No matching option found for: Montana State University (candidates:
    // Engineering Mechanics | Mechanical Engineering)'. Those are
    // fieldsOfStudy results, not schools. Closing stray panels on the way out
    // is inherently racy (Workday can re-open one asynchronously off a late
    // network round-trip at any moment), so instead of trying to guarantee
    // no foreign panel is open, just refuse to ever look at one.
    function panelAllowed(panel) {
      var host = associatedPanelHost(panel);
      if (host) {
        // A portaled multiselect panel: accept ONLY this field's own.
        return widgetIdsForField().indexOf(host.getAttribute('data-associated-widget')) !== -1;
      }
      // No assoc host: a Degree-style popper or an inline list. Legitimate
      // for a non-multiselect field only — a multiselect's real panel is
      // always portaled, so an unhosted list can't be the one we want.
      return !isMultiselectField();
    }

    // Click to open the dropdown — typeahead's fallback path, and the only
    // path for a non-typeahead button-combo like Degree.
    triggerEl.click();

    var listbox = await waitFor(function() {
      var candidates = document.querySelectorAll('[role="listbox"], [role="menu"]');
      for (var c = 0; c < candidates.length; c++) {
        var cand = candidates[c];
        if (isSelectedItemList(cand)) continue;
        if (!panelAllowed(cand)) continue;
        if (cand.querySelectorAll('[role="option"]').length > 0) return cand;
      }
      // Ancestor-scoped fallback near the trigger, same exclusions applied.
      var parent = triggerEl.parentElement;
      var depth = 0;
      while (parent && depth < 5) {
        var options = parent.querySelectorAll('[role="option"]');
        for (var o = 0; o < options.length; o++) {
          if (!isSelectedItemList(options[o]) && panelAllowed(options[o])) return parent;
        }
        parent = parent.parentElement;
        depth++;
      }
      return null;
    }, { timeout: 4000, interval: 100 });

    if (!listbox && isMultiselectField()) {
      // Deliberately fails loudly rather than falling back to the old
      // doc-wide behaviour: silently accepting a different field's panel is
      // exactly how wrong data got entered. If this shows a non-empty host
      // list alongside field ids that never intersect it, widgetIdsForField()
      // needs another uuid source for this tenant.
      var openHosts = [];
      var allHosts = document.querySelectorAll('[data-associated-widget]');
      for (var oh = 0; oh < allHosts.length; oh++) openHosts.push(allHosts[oh].getAttribute('data-associated-widget'));
      console.warn('[WD-Autofill] DIAGNOSTIC: no panel belonging to this field for "' + optionText + '"', {
        fieldWrapper: (wrapper.getAttribute && wrapper.getAttribute('data-fkit-id')) || null,
        fieldWidgetIds: widgetIdsForField(),
        openPanelHosts: openHosts
      });
    }

    if (!listbox) {
      console.warn('[WD-Autofill] Dropdown listbox did not appear for: ' + optionText);
      await closeAnyOpenDropdown(closeTarget);
      return false;
    }

    // Find matching option (excluding already-selected pills, same reason as above).
    var options = listbox.querySelectorAll('[role="option"]');
    var matchedOption = null;
    for (var i = 0; i < options.length; i++) {
      if (isSelectedItemList(options[i])) continue;
      var optText = normalizeText(options[i].textContent);
      if (optText.indexOf(normWanted) !== -1) {
        matchedOption = options[i];
        break;
      }
    }

    if (!matchedOption) {
      var realOptions = [];
      for (var r = 0; r < options.length; r++) {
        if (!isSelectedItemList(options[r])) realOptions.push(options[r]);
      }
      // If no text match, try the single remaining option (typeahead may have filtered to one).
      if (typeahead && realOptions.length === 1) {
        matchedOption = realOptions[0];
      } else {
        console.warn('[WD-Autofill] No matching option found for: ' + optionText + ' (candidates: ' +
          realOptions.map(function(o) { return o.textContent.trim(); }).join(' | ') + ')');
        await closeAnyOpenDropdown(closeTarget);
        return false;
      }
    }

    // Confirmed via a live saved page: these results rows are react-virtualized
    // list items whose [role="option"] wrapper is NOT the real control — each
    // row has a nested <input type="radio" data-automation-id="radioBtn">, and
    // that radio's checked state (not the wrapper's aria-selected, which is
    // just react-virtualized's keyboard-focus indicator) is what actually
    // commits the choice. Clicking the wrapper div was a no-op; click the
    // radio input itself.
    var clickTarget = matchedOption.querySelector('input[data-automation-id="radioBtn"]') ||
      matchedOption.querySelector('input[type="radio"]') || matchedOption;
    clickTarget.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    clickTarget.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    clickTarget.click();

    var result = await waitAndEvaluate(1500);
    if (result.verdict === 'correct') {
      await closeAnyOpenDropdown(closeTarget);
      return true;
    }
    if (result.verdict === 'wrong') {
      await cleanupWrong(result.state);
      await closeAnyOpenDropdown(closeTarget);
      return false;
    }

    // Nothing registered from the click — try targeted keyboard navigation.
    // Confirmed via a live saved page: both this results list and the Degree
    // popup track keyboard focus via aria-activedescendant on the listbox,
    // set to the focused option's own id. A single blind ArrowDown+Enter
    // (the old approach) only ever reaches the 2nd item — useless for a
    // ~20-item list like Degree. Instead press ArrowDown repeatedly and
    // check aria-activedescendant against matchedOption's real id after each
    // press, so this actually verifies it landed on the right item before
    // committing with Enter, rather than hoping.
    var navFocusEl = (typeInput && typeof typeInput.focus === 'function') ? typeInput
      : (typeof triggerEl.focus === 'function' ? triggerEl : null);
    if (navFocusEl && matchedOption.id && listbox.hasAttribute('aria-activedescendant')) {
      try { navFocusEl.focus(); } catch (_) {}
      var arrowOpts = { bubbles: true, cancelable: true, key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 };
      var reached = (listbox.getAttribute('aria-activedescendant') === matchedOption.id);
      for (var nav = 0; nav < 60 && !reached; nav++) {
        navFocusEl.dispatchEvent(new KeyboardEvent('keydown', arrowOpts));
        await new Promise(function(r) { setTimeout(r, 40); });
        reached = (listbox.getAttribute('aria-activedescendant') === matchedOption.id);
      }
      if (reached) {
        navFocusEl.dispatchEvent(new KeyboardEvent('keydown', {
          bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13
        }));
        result = await waitAndEvaluate(1500);
        if (result.verdict === 'correct') {
          await closeAnyOpenDropdown(closeTarget);
          return true;
        }
        if (result.verdict === 'wrong') {
          await cleanupWrong(result.state);
          await closeAnyOpenDropdown(closeTarget);
          return false;
        }
      } else {
        console.warn('[WD-Autofill] Keyboard navigation never reached option "' + optionText + '" (id ' + matchedOption.id + ') after 60 ArrowDown presses.');
      }
    }

    console.warn('[WD-Autofill] DIAGNOSTIC (selection failed) for "' + optionText + '":', {
      listboxHTML: (listbox && listbox.outerHTML ? listbox.outerHTML.slice(0, 400) : null),
      matchedOptionHTML: (matchedOption && matchedOption.outerHTML ? matchedOption.outerHTML.slice(0, 300) : null),
      wrapperText: (wrapper && wrapper.textContent ? wrapper.textContent.trim() : null)
    });
    console.warn('[WD-Autofill] Clicked matching option "' + optionText + '" but the selection did not register — treating as failed.');
    await closeAnyOpenDropdown(closeTarget);
    return false;

  } catch (e) {
    console.warn('[WD-Autofill] Error in selectDropdownOption for "' + optionText + '":', e);
    await closeAnyOpenDropdown(closeTarget);
    return false;
  }
}

/**
 * Force-closes any lingering open dropdown for the field selectDropdownOption
 * just worked with, and ACTIVELY VERIFIES it actually closed before
 * returning. History: a v1.10 version called this unconditionally on every
 * exit but grabbed whatever document.activeElement happened to be — blind
 * and global — and that broke a different, unrelated field. v1.11 rescoped
 * it to failure-only, which a live screenshot then proved wasn't the real
 * fix either: Field of Study can commit a REAL, correct pill and still leave
 * its own results panel open (Workday's own multi-select-style UX, not a bug
 * in the commit itself), so success paths need closing too. v1.12 scoped
 * this to the specific element each call used and called it on every exit,
 * success included — but a live run STILL showed multiple fields' panels
 * open simultaneously by the end, proving a single fire-and-forget
 * Escape+blur isn't reliably closing these panels at all. This version
 * retries with two different close techniques and actively polls for the
 * panel's removal from the DOM after each attempt, instead of assuming
 * either technique worked:
 *   1. Escape keydown+keyup and .blur() on the specific target, AND on
 *      document.activeElement if that's drifted to something else by now
 *      (blur()/Escape only do anything on whatever's REALLY focused).
 *   2. A synthetic outside mousedown+mouseup on document.body — some
 *      Workday comboboxes close via an outside-click listener rather than
 *      (or in addition to) a blur/Escape handler, which a synthetic,
 *      untrusted event dispatched directly on the field's own input may not
 *      trigger. document.body isn't a link/button, so this can't cause
 *      navigation or an unrelated action.
 * Never throws. Gives up after a bounded number of attempts (so a stubborn
 * panel can't hang the whole fill run) and just warns — the NEXT field's own
 * settle-barrier (see the top of selectDropdownOption) gets another chance
 * before it starts.
 */
async function closeAnyOpenDropdown(target) {
  try {
    for (var attempt = 0; attempt < 3; attempt++) {
      if (!findOpenResultsPanel()) return true;

      var escOpts = { bubbles: true, cancelable: true, key: 'Escape', code: 'Escape', keyCode: 27, which: 27 };
      var el = target || document.activeElement;
      if (el) {
        el.dispatchEvent(new KeyboardEvent('keydown', escOpts));
        el.dispatchEvent(new KeyboardEvent('keyup', escOpts));
        if (typeof el.blur === 'function') el.blur();
      }
      if (document.activeElement && document.activeElement !== el && document.activeElement !== document.body) {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', escOpts));
        if (typeof document.activeElement.blur === 'function') document.activeElement.blur();
      }
      try {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      } catch (_) {}

      var gone = await waitFor(function() { return findOpenResultsPanel() ? null : true; }, { timeout: 500, interval: 100 });
      if (gone) return true;
    }
    console.warn('[WD-Autofill] A results panel is still open after repeated close attempts — it may bleed into the next field; check manually.');
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * Generic async poll helper: resolves with the truthy result of conditionFn(),
 * or resolves null on timeout. Never throws.
 */
function waitFor(conditionFn, cfg) {
  cfg = cfg || {};
  var timeout = cfg.timeout || 2000;
  var interval = cfg.interval || 100;

  return new Promise(function(resolve) {
    var elapsed = 0;
    var result = conditionFn();
    if (result) {
      resolve(result);
      return;
    }

    var timer = setInterval(function() {
      elapsed += interval;
      if (elapsed >= timeout) {
        clearInterval(timer);
        resolve(null);
        return;
      }
      var r = conditionFn();
      if (r) {
        clearInterval(timer);
        resolve(r);
      }
    }, interval);
  });
}

/**
 * Locate the container element for a section by searching for a heading whose
 * text matches headingText (case-insensitive), then walk up to a parent that
 * also contains an "Add" button. Returns null if not found (logs a warning).
 */
function findSectionContainer(headingText) {
  if (!headingText) return null;

  var normHeading = normalizeText(headingText);

  // Search all elements that might be headings
  var headingSelector = 'h1, h2, h3, h4, h5, h6, [role="heading"], legend, .css-1baulvz, .css-1f5yd0q, .css-13o7a3p, label.css-11sh92a';
  var headings = document.querySelectorAll(headingSelector);

  var matchedHeading = null;
  for (var i = 0; i < headings.length; i++) {
    var text = normalizeText(headings[i].textContent);
    if (text.indexOf(normHeading) !== -1) {
      matchedHeading = headings[i];
      break;
    }
  }

  if (!matchedHeading) {
    // Broader search: look for any element containing the heading text
    var allElements = document.querySelectorAll('div, span, fieldset');
    for (var j = 0; j < allElements.length; j++) {
      var el = allElements[j];
      if (el.children.length > 0) continue; // prefer leaf elements
      var elText = normalizeText(el.textContent);
      if (elText.indexOf(normHeading) !== -1) {
        // Walk up to find a parent with an "Add" button
        var walk = el;
        var depth = 0;
        while (walk && walk !== document.body && depth < 8) {
          if (walk.querySelector && walk.querySelector('button') && containsAddButton(walk)) {
            matchedHeading = el;
            return walk;
          }
          walk = walk.parentElement;
          depth++;
        }
      }
    }

    if (!matchedHeading) {
      console.warn('[WD-Autofill] Could not find section container for: "' + headingText + '"');
      return null;
    }
  }

  // Walk up from the heading to find a container with an "Add" button
  var parent = matchedHeading.parentElement;
  var depth = 0;
  while (parent && parent !== document.body && depth < 10) {
    if (containsAddButton(parent)) {
      return parent;
    }
    parent = parent.parentElement;
    depth++;
  }

  // Fallback: return the heading's parent anyway
  console.warn('[WD-Autofill] Found section heading "' + headingText + '" but no "Add" button in ancestors; returning heading parent');
  return matchedHeading.parentElement;
}

/** Check if an element contains a button with "Add" text */
function containsAddButton(el) {
  if (!el || !el.querySelector) return false;
  var buttons = el.querySelectorAll('button, [role="button"], a');
  for (var i = 0; i < buttons.length; i++) {
    var text = normalizeText(buttons[i].textContent);
    if (text === 'add' || text === '+ add' || text === 'add another' || text.indexOf('add') === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Within a section container, find and click the "Add" button.
 * Returns true/false.
 */
function clickAddButton(sectionContainer) {
  if (!sectionContainer) return false;

  var buttons = sectionContainer.querySelectorAll('button, [role="button"], a');
  for (var i = 0; i < buttons.length; i++) {
    var text = normalizeText(buttons[i].textContent);
    if (text === 'add' || text === '+ add' || text === 'add another' || text.indexOf('add') === 0) {
      try {
        buttons[i].click();
        return true;
      } catch (e) {
        console.warn('[WD-Autofill] Error clicking Add button:', e);
        return false;
      }
    }
  }

  console.warn('[WD-Autofill] No Add button found in section container');
  return false;
}

// ============================================================================
// ---- SECTION: PANEL/FIELD HELPERS (Workday data-automation-id / data-fkit-id) ----
// Workday's own repeating-section entries carry data-fkit-id="<prefix>-<N>--null"
// on each entry's root container, and each field within it carries
// data-fkit-id="<prefix>-<N>--<fieldKey>" (e.g. "workExperience-12--jobTitle").
// prefix is "education" or "workExperience". These are Workday's own stable
// component ids, verified against a real saved application page.
// ============================================================================

/** Return all existing entry-panel root elements for a section, in DOM order. */
function getPanelsByPrefix(prefix) {
  return Array.prototype.slice.call(
    document.querySelectorAll('[data-fkit-id^="' + prefix + '-"][data-fkit-id$="--null"]')
  );
}

/**
 * Find the section's "Add"/"Add Another" button given its already-existing
 * panels, by walking up from the last panel to the nearest ancestor that
 * contains an add-button. Returns null if there are no existing panels yet
 * (caller should fall back to findSectionContainer/clickAddButton below).
 */
function findAddButtonByPrefix(panels) {
  if (!panels || !panels.length) return null;
  var el = panels[panels.length - 1];
  var depth = 0;
  while (el && depth < 10) {
    var btn = el.querySelector('[data-automation-id="add-button"]');
    if (btn) return btn;
    el = el.parentElement;
    depth++;
  }
  return null;
}

/**
 * Find the "Delete" button that removes a single entry panel. Verified
 * structure: each panel sits in a `[role="group"]` wrapper alongside a
 * sibling div holding the "Education N"/"Work Experience N" heading and a
 * Delete button — so the panel's own parentElement is exactly the right,
 * tightly-scoped place to look. Returns null if not found (e.g. Workday
 * hides Delete when only one entry remains — never treat that as an error).
 */
function findDeleteButtonForPanel(panelEl) {
  if (!panelEl || !panelEl.parentElement) return null;
  var buttons = panelEl.parentElement.querySelectorAll('button');
  for (var i = 0; i < buttons.length; i++) {
    if (normalizeText(buttons[i].textContent) === 'delete') return buttons[i];
  }
  return null;
}

/** True if a multiselect field (school/fieldOfStudy) currently has a selected pill. */
function multiselectHasValue(panelEl, fieldKey) {
  var wrapper = fieldWrapperInPanel(panelEl, fieldKey);
  if (!wrapper) return false;
  return !!wrapper.querySelector('[data-automation-id="selectedItemList"] [data-automation-id="selectedItem"]');
}

/** True if a plain text/textarea input field currently has a non-empty value. */
function textFieldHasValue(panelEl, fieldKey) {
  var field = fieldInPanel(panelEl, fieldKey);
  return !!(field && field.value && field.value.trim().length > 0);
}

/** True if a button-style single-select (degree) has moved off its "Select One" placeholder. */
function buttonFieldHasValue(panelEl, fieldKey) {
  var btn = fieldInPanel(panelEl, fieldKey);
  if (!btn) return false;
  var t = normalizeText(btn.textContent);
  return !!t && t !== 'select one';
}

/**
 * True only if a panel has NO real data in any of its known fields — used to
 * decide whether a leftover panel is safe to auto-delete. Never returns true
 * for a panel that has anything filled in, whether by this script or by hand.
 */
function isPanelBlank(prefix, panelEl) {
  if (prefix === 'education') {
    return !multiselectHasValue(panelEl, 'school') &&
           !buttonFieldHasValue(panelEl, 'degree') &&
           !multiselectHasValue(panelEl, 'fieldOfStudy') &&
           !textFieldHasValue(panelEl, 'gpa');
  }
  return !textFieldHasValue(panelEl, 'jobTitle') &&
         !textFieldHasValue(panelEl, 'companyName') &&
         !textFieldHasValue(panelEl, 'location') &&
         !textFieldHasValue(panelEl, 'roleDescription');
}

/**
 * Remove trailing leftover panels beyond what's actually needed — but ONLY
 * ones confirmed blank by isPanelBlank(). Stops (and just logs a warning)
 * the moment it hits a non-blank panel, a panel with no Delete button
 * (Workday won't let you delete the last one), or a click that didn't
 * actually reduce the panel count — it never guesses past those.
 */
async function cleanupExcessBlankPanels(prefix, neededCount, addLog) {
  var removed = 0;
  while (true) {
    var panels = getPanelsByPrefix(prefix);
    if (panels.length <= neededCount) break;

    var last = panels[panels.length - 1];
    if (!isPanelBlank(prefix, last)) {
      addLog('Warning: ' + panels.length + ' ' + prefix + ' panels exist but only ' +
        neededCount + ' are configured, and the extra one(s) have data in them — leaving them, check manually.');
      break;
    }

    var delBtn = findDeleteButtonForPanel(last);
    if (!delBtn) {
      addLog('Warning: found a blank extra ' + prefix + ' panel but no Delete button for it — leaving it, remove manually.');
      break;
    }

    var countBefore = panels.length;
    delBtn.click();
    var shrank = await waitFor(function() {
      return getPanelsByPrefix(prefix).length < countBefore ? true : null;
    }, { timeout: 3000, interval: 150 });

    if (!shrank) {
      addLog('Warning: clicked Delete on a blank extra ' + prefix + ' panel but the count did not go down (a confirmation dialog may have appeared) — leaving it, check manually.');
      break;
    }
    removed++;
  }
  if (removed > 0) addLog('Removed ' + removed + ' blank leftover ' + prefix + ' panel(s) before filling.');
  return removed;
}

/**
 * Within a panel, find the interactive control (input/textarea/button) for a
 * Workday field key, e.g. "school", "degree", "jobTitle", "currentlyWorkHere".
 */
function fieldInPanel(panelEl, fieldKey) {
  var wrapper = fieldWrapperInPanel(panelEl, fieldKey);
  if (!wrapper) return null;
  return wrapper.querySelector('input, textarea, button') || null;
}

/**
 * Fill a plain text <input>/<textarea> the way a person does: real focus,
 * set the value, then a real blur.
 *
 * Why the focus/blur matters. A bare setNativeInputValue() puts the text on
 * screen but can leave Workday's own form model unaware of it, so the value
 * silently vanishes on the next re-render or at submit time. This is the same
 * display-vs-internal-state desync already proven on this tenant's date
 * fields (see fillDateField), where a real click-on/click-off was what made
 * Workday actually register the value.
 *
 * It bit the role-description textarea hardest for a structural reason: the
 * description is the LAST field filled in each experience entry, so unlike
 * jobTitle/company/location — which get incidentally blurred when the script
 * goes on to click a dropdown or date field afterwards — nothing ever
 * followed it to trigger a commit. All of them now blur explicitly rather
 * than relying on that side effect.
 *
 * NOTE: deliberately NOT used for a multiselect typeahead's search input.
 * Focusing an empty one of those makes Workday open its own unfiltered
 * "browse everything" list, which broke Field of Study in v1.12.0. These are
 * ordinary text fields with no attached dropdown, so that hazard is absent.
 *
 * Returns true if the value verifiably stuck on the element.
 */
async function fillTextField(el, value) {
  if (!el) return false;
  var mouseOpts = { bubbles: true, cancelable: true };

  var how = [];

  try {
    el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    el.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    if (typeof el.focus === 'function') el.focus();
  } catch (_) {}

  // Path 1: let the BROWSER insert the text, which is what actually fixed the
  // role-description textarea. execCommand('insertText') on a focused field
  // produces genuine, trusted beforeinput/input events — indistinguishable
  // from typing or pasting — so a React-controlled component cannot ignore
  // it. The native-setter trick in Path 2 only ever dispatches SYNTHETIC
  // events, which is enough for some Workday fields (the plain text inputs
  // all persisted that way) but was silently dropped by the description
  // textarea: the text rendered, and then wasn't there at submit time.
  // select() first so this REPLACES any existing content instead of
  // appending to it.
  try {
    if (typeof el.select === 'function') el.select();
    if (document.execCommand && document.execCommand('insertText', false, value)) how.push('execCommand');
  } catch (_) {}

  // Path 2: fall back to the native property setter only if Path 1 didn't
  // land the value (execCommand is deprecated and may be unavailable).
  if (el.value !== value) {
    setNativeInputValue(el, value);
    how.push('nativeSetter');
  }

  await new Promise(function(r) { setTimeout(r, 60); });

  // Click away (mirrors the date-field fix) and blur, so Workday commits.
  try {
    document.body.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    document.body.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    if (typeof el.blur === 'function') el.blur();
  } catch (_) {}
  await new Promise(function(r) { setTimeout(r, 120); });

  var ok = (el.value === value);
  if (!ok) {
    // Print exactly which path was attempted and what the field actually
    // holds — enough to tell "never accepted the text" apart from "accepted
    // it, then Workday reset it on blur" without another guess-and-check round.
    console.warn('[WD-Autofill] DIAGNOSTIC: text field did not hold its value', {
      field: el.id || (el.getAttribute && el.getAttribute('data-automation-id')) || el.tagName,
      pathsTried: how,
      expectedLength: value.length,
      actualLength: (el.value || '').length,
      actualStart: (el.value || '').slice(0, 60)
    });
  }
  return ok;
}

/** Find the wrapper div for a field key within a panel (used for the date sub-fields). */
function fieldWrapperInPanel(panelEl, fieldKey) {
  if (!panelEl) return null;
  return panelEl.querySelector('[data-fkit-id$="--' + fieldKey + '"]') || null;
}

/**
 * Fill a "MM/YYYY" value into a Workday startDate/endDate field — a fieldset
 * containing two separate spinbutton <input>s (Month, Year), each carrying
 * data-automation-id="dateSectionMonth-input" / "dateSectionYear-input".
 * Returns true if at least one sub-field was found and set.
 *
 * Setting the month/year <input>s' values alone leaves Workday's own
 * "field is required" validation still tripped — confirmed against a saved
 * error-state snapshot (sites/7.htm) where both inputs already showed the
 * correct value/aria-valuenow, yet the group's aria-labelledby still
 * included "ERROR". Live manual testing showed clicking the field's
 * data-automation-id="dateIcon" calendar-icon button, then clicking away,
 * makes the error disappear — Workday's validation re-checks the group on
 * that real focus/blur-style interaction, not on the raw input values. This
 * replicates that exact click-on/click-off sequence.
 */
async function fillDateField(panelEl, fieldKey, mmYYYY, log, label) {
  var wrapper = fieldWrapperInPanel(panelEl, fieldKey);
  if (!wrapper) {
    log('Could not find date field for ' + label + ' (this Workday tenant may not have one here) — skipped');
    return false;
  }
  var parts = String(mmYYYY).split('/');
  if (parts.length !== 2) {
    log('Bad date value for ' + label + ': "' + mmYYYY + '" (expected MM/YYYY) — skipped');
    return false;
  }
  var mm = parts[0], yyyy = parts[1];
  var monthEl = wrapper.querySelector('[data-automation-id="dateSectionMonth-input"]');
  var yearEl = wrapper.querySelector('[data-automation-id="dateSectionYear-input"]');
  var did = false;

  if (monthEl) {
    setNativeInputValue(monthEl, mm);
    did = true;
  }
  if (yearEl) {
    setNativeInputValue(yearEl, yyyy);
    did = true;
  }
  if (!did) {
    log('Date field for ' + label + ' has no Month/Year sub-inputs — skipped, check manually');
    return false;
  }
  if (!monthEl || !yearEl) {
    log('Only set part of the date for ' + label + ' (missing ' + (monthEl ? 'year' : 'month') + ' sub-field) — check manually');
  }

  var mouseOpts = { bubbles: true, cancelable: true };
  var icon = wrapper.querySelector('[data-automation-id="dateIcon"]');
  if (icon) {
    icon.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    icon.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    icon.click();
    await new Promise(function(r) { setTimeout(r, 300); });
    // Click off: a neutral element outside this field's wrapper, mirroring
    // the user's manual "click the icon, then click off" test.
    document.body.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    document.body.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    if (typeof icon.blur === 'function') icon.blur();
    await new Promise(function(r) { setTimeout(r, 200); });
  } else {
    // No calendar icon found on this tenant — fall back to a real
    // focus()/blur() cycle (not just a synthetic blur Event) on the last
    // sub-field set, so at least a genuine native focus transition fires.
    var lastEl = yearEl || monthEl;
    if (lastEl && typeof lastEl.focus === 'function') {
      lastEl.focus();
      if (typeof lastEl.blur === 'function') lastEl.blur();
    }
  }
  return did;
}

// ============================================================================
// ---- SECTION: FILL LOGIC ----
// ============================================================================

/**
 * Fill one education entry panel with the given entry data.
 * Logs warnings via logFn for any fields not found; never throws.
 */
async function fillEducationEntry(panelEl, entryData, index, logFn) {
  if (!panelEl || !entryData) return;

  var log = logFn || function() {};

  if (entryData.institution && entryData.institution.indexOf('FIXME') !== 0) {
    var schoolField = fieldInPanel(panelEl, 'school');
    if (schoolField) {
      var okSchool = await selectDropdownOption(schoolField, entryData.institution, { typeahead: true });
      if (!okSchool) log('Could not confirm institution match for entry ' + index + ' — check it manually: "' + entryData.institution + '"');
    } else {
      log('Could not find: institution (school) for entry ' + index);
    }
  }

  if (entryData.degree && entryData.degree.indexOf('FIXME') !== 0) {
    var degreeField = fieldInPanel(panelEl, 'degree');
    if (degreeField) {
      var candidates = degreeCandidates(entryData.degree);
      var matchedDegree = false;
      for (var d = 0; d < candidates.length && !matchedDegree; d++) {
        matchedDegree = await selectDropdownOption(degreeField, candidates[d], { typeahead: true });
      }
      if (!matchedDegree) log('Could not match degree for entry ' + index + ' — tried [' + candidates.join(', ') + ']; select manually');
    } else {
      log('Could not find: degree for entry ' + index);
    }
  }

  if (entryData.fieldOfStudy && entryData.fieldOfStudy.indexOf('FIXME') !== 0) {
    var fosField = fieldInPanel(panelEl, 'fieldOfStudy');
    if (fosField) {
      var okFos = await selectDropdownOption(fosField, entryData.fieldOfStudy, { typeahead: true });
      if (!okFos) log('Could not confirm field of study match for entry ' + index + ' — check it manually: "' + entryData.fieldOfStudy + '"');
    } else {
      log('Could not find: fieldOfStudy for entry ' + index);
    }
  }

  // Dates/GPA aren't present on every Workday tenant's Education section —
  // fillDateField / the direct lookup below just log a harmless skip if absent.
  if (entryData.from && entryData.from.indexOf('FIXME') !== 0) {
    await fillDateField(panelEl, 'startDate', entryData.from, log, 'education entry ' + index + ' start date');
  }
  if (entryData.to && entryData.to.indexOf('FIXME') !== 0) {
    await fillDateField(panelEl, 'endDate', entryData.to, log, 'education entry ' + index + ' end date');
  }
  if (entryData.gpa) {
    var gpaField = fieldInPanel(panelEl, 'gpa');
    if (gpaField) {
      await fillTextField(gpaField, entryData.gpa);
    } else {
      log('No GPA field found for entry ' + index + ' (this Workday tenant may not have one) — skipped');
    }
  }
}

/**
 * Fill one work experience entry panel with the given entry data.
 * Logs warnings via logFn for any fields not found; never throws.
 */
async function fillExperienceEntry(panelEl, entryData, index, logFn) {
  if (!panelEl || !entryData) return;

  var log = logFn || function() {};

  if (entryData.jobTitle) {
    var jobTitleField = fieldInPanel(panelEl, 'jobTitle');
    if (!jobTitleField) log('Could not find: jobTitle for entry ' + index);
    else if (!await fillTextField(jobTitleField, entryData.jobTitle)) {
      log('Job title for entry ' + index + ' did not stick — check it manually.');
    }
  }

  if (entryData.company) {
    var companyField = fieldInPanel(panelEl, 'companyName');
    if (!companyField) log('Could not find: company for entry ' + index);
    else if (!await fillTextField(companyField, entryData.company)) {
      log('Company for entry ' + index + ' did not stick — check it manually.');
    }
  }

  if (entryData.location) {
    var locField = fieldInPanel(panelEl, 'location');
    if (!locField) log('Could not find: location for entry ' + index);
    else if (!await fillTextField(locField, entryData.location)) {
      log('Location for entry ' + index + ' did not stick — check it manually.');
    }
  }

  // Currently-work-here checkbox — a real .click() toggles it and fires the
  // events Workday's controlled component actually listens for.
  if (entryData.currentlyWorkHere) {
    var cwhField = fieldInPanel(panelEl, 'currentlyWorkHere');
    if (cwhField) {
      if (!cwhField.checked) cwhField.click();
    } else {
      log('Could not find: "currently work here" checkbox for entry ' + index);
    }
  }

  if (entryData.from && entryData.from.indexOf('FIXME') !== 0) {
    await fillDateField(panelEl, 'startDate', entryData.from, log, 'experience entry ' + index + ' start date');
  }
  if (!entryData.currentlyWorkHere && entryData.to && entryData.to.indexOf('FIXME') !== 0) {
    await fillDateField(panelEl, 'endDate', entryData.to, log, 'experience entry ' + index + ' end date');
  }

  if (entryData.description) {
    var descField = fieldInPanel(panelEl, 'roleDescription');
    if (!descField) log('Could not find: description for entry ' + index);
    else if (!await fillTextField(descField, entryData.description)) {
      log('Role description for entry ' + index + ' did not stick — check it manually.');
    }
  }
}

/**
 * Fill one section (education or work experience): first auto-remove any
 * trailing leftover panels beyond what's needed (only if they're confirmed
 * blank — see cleanupExcessBlankPanels), then reuse any pre-existing panel(s)
 * (Workday sometimes shows one blank entry before any action is taken), then
 * click Add for any remaining entries beyond what already exists. This is
 * what fixes "extra panels created", "first entry left blank", and stale
 * leftovers from a previous run confusing a fresh one — the old version
 * always clicked Add even when a panel was already sitting there, and never
 * cleaned up after itself.
 */
async function fillSection(prefix, entries, fillFn, headingFallbackNames, addLog) {
  var filled = 0;

  await cleanupExcessBlankPanels(prefix, entries.length, addLog);

  for (var i = 0; i < entries.length; i++) {
    var panels = getPanelsByPrefix(prefix);
    var panel;

    if (i < panels.length) {
      // Reuse an existing panel instead of clicking Add.
      panel = panels[i];
    } else {
      var countBefore = panels.length;
      var addBtn = findAddButtonByPrefix(panels);

      if (addBtn) {
        try {
          addBtn.click();
        } catch (e) {
          addLog('Warning: Error clicking Add button for entry ' + (i + 1) + ': ' + e);
          continue;
        }
      } else {
        // No panels exist yet — fall back to the heading-text heuristic to
        // find the section and click its Add button for the very first entry.
        var container = null;
        for (var h = 0; h < headingFallbackNames.length && !container; h++) {
          container = findSectionContainer(headingFallbackNames[h]);
        }
        if (!container) {
          addLog('Warning: Could not locate the ' + headingFallbackNames[0] + ' section for entry ' + (i + 1));
          continue;
        }
        if (!clickAddButton(container)) {
          addLog('Warning: Could not click Add button for entry ' + (i + 1) + ' (' + headingFallbackNames[0] + ')');
          continue;
        }
      }

      var newPanel = await waitFor(function() {
        var p = getPanelsByPrefix(prefix);
        if (p.length > countBefore) return p[p.length - 1];
        return null;
      }, { timeout: 3000, interval: 200 });

      if (!newPanel) {
        addLog('Warning: New panel did not appear for entry ' + (i + 1) + ' (' + headingFallbackNames[0] + ')');
        continue;
      }

      await new Promise(function(r) { setTimeout(r, 300); });
      panel = newPanel;
    }

    await fillFn(panel, entries[i], i + 1, addLog);
    filled++;
  }

  return filled;
}

/**
 * Main orchestrator: fills Education and Work Experience sections and
 * reports results via toast + console.
 */
async function runAutofill() {
  var logMessages = [];
  var warnings = [];

  function addLog(msg) {
    logMessages.push(msg);
    console.log('[WD-Autofill] ' + msg);
    if (msg.indexOf('Could not') === 0 || msg.indexOf('Skipped') === 0 ||
        msg.indexOf('Warning') === 0 || msg.indexOf('No GPA') === 0 ||
        msg.indexOf('Bad date') === 0 || msg.indexOf('Only set part') === 0 ||
        msg.indexOf('Date field') === 0 || msg.indexOf('Removed') === 0) {
      warnings.push(msg);
    }
  }

  var eduFilled = await fillSection('education', RESUME_DATA.education, fillEducationEntry, ['Education'], addLog);
  var expFilled = await fillSection('workExperience', RESUME_DATA.experience, fillExperienceEntry, ['Work Experience', 'Experience'], addLog);

  var summary = 'Filled ' + eduFilled + ' education entries, ' + expFilled + ' experience entries.';
  if (warnings.length > 0) {
    summary += '\n' + warnings.join('\n');
  }

  showToast(summary);
  console.log('[WD-Autofill] Full log:', logMessages);
}

// ============================================================================
// ---- SECTION: UI ----
// ============================================================================

/**
 * Show a toast notification with the given message.
 * Multi-line messages are rendered as separate <div> lines.
 * Auto-dismisses after ~8 seconds, or on click.
 */
function showToast(message) {
  var toastId = 'wd-autofill-toast';
  var existing = document.getElementById(toastId);
  if (existing) {
    existing.parentNode.removeChild(existing);
  }

  var toast = document.createElement('div');
  toast.id = toastId;
  toast.style.cssText =
    'position:fixed;bottom:80px;right:20px;z-index:999999;' +
    'background:#1a1a2e;color:#fff;padding:16px 20px;border-radius:8px;' +
    'font-family:sans-serif;font-size:14px;line-height:1.5;max-width:420px;' +
    'box-shadow:0 4px 20px rgba(0,0,0,0.3);' +
    'word-wrap:break-word;white-space:pre-wrap;';

  // Split message by newlines
  var lines = message.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var line = document.createElement('div');
    line.textContent = lines[i];
    if (i > 0) {
      line.style.marginTop = '6px';
      line.style.fontSize = '13px';
      line.style.color = '#ffd700'; // gold for warnings
    }
    toast.appendChild(line);
  }

  // Close on click
  toast.style.cursor = 'pointer';
  toast.addEventListener('click', function() {
    if (toast.parentNode) toast.parentNode.removeChild(toast);
  });

  document.body.appendChild(toast);

  // Auto-dismiss after 8 seconds
  setTimeout(function() {
    if (toast.parentNode) {
      toast.style.transition = 'opacity 0.5s';
      toast.style.opacity = '0';
      setTimeout(function() {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 500);
    }
  }, 8000);
}

/**
 * Inject a floating autofill button into the page.
 * Dedupes by id: only creates one. Idempotent (checks before creating).
 */
function injectButton() {
  var btnId = 'wd-autofill-btn';
  if (document.getElementById(btnId)) return;

  var btn = document.createElement('button');
  btn.id = btnId;
  btn.textContent = 'Autofill Education/Experience';
  btn.style.cssText =
    'position:fixed;bottom:20px;right:20px;z-index:999999;' +
    'padding:12px 20px;background:#2563eb;color:#fff;border:none;' +
    'border-radius:8px;font-family:sans-serif;font-size:15px;' +
    'font-weight:600;cursor:pointer;box-shadow:0 4px 12px rgba(37,99,235,0.4);' +
    'transition:background 0.2s, transform 0.15s;';

  btn.addEventListener('mouseenter', function() {
    btn.style.background = '#1d4ed8';
  });
  btn.addEventListener('mouseleave', function() {
    btn.style.background = '#2563eb';
  });
  btn.addEventListener('mousedown', function() {
    btn.style.transform = 'scale(0.97)';
  });
  btn.addEventListener('mouseup', function() {
    btn.style.transform = 'scale(1)';
  });

  btn.addEventListener('click', function(e) {
    e.preventDefault();
    runAutofill();
  });

  document.body.appendChild(btn);
}

// ============================================================================
// ---- SECTION: INIT ----
// ============================================================================

function init() {
  // Inject button immediately
  injectButton();

  // Register Tampermonkey menu command if available
  if (typeof GM_registerMenuCommand === 'function') {
    try {
      GM_registerMenuCommand('Run Workday Autofill on this page', runAutofill);
    } catch (e) {
      console.warn('[WD-Autofill] GM_registerMenuCommand registration failed:', e);
    }
  }

  // Watch for SPA re-renders that might remove our button
  var observer = null;
  try {
    observer = new MutationObserver(function(mutations) {
      // Debounce: only check if we've seen mutations in the last 500ms
      if (observer._debounceTimer) return;
      observer._debounceTimer = setTimeout(function() {
        observer._debounceTimer = null;
        if (!document.getElementById('wd-autofill-btn')) {
          injectButton();
        }
      }, 500);
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
  } catch (e) {
    console.warn('[WD-Autofill] MutationObserver setup failed:', e);
  }
}

// Defensive wrap: a DOM quirk on a weird Workday build should not crash the whole script
try {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
} catch (e) {
  console.error('[WD-Autofill] Initialization error:', e);
}

})();
