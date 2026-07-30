# Workday Education/Experience Autofill

A Tampermonkey/Violentmonkey userscript that fills the **Education** and **Work
Experience** sections of Workday-hosted job applications from a config block you
edit once — on a manual button click.

Workday applications make you retype your entire education and work history for
every single employer. This does that part. You still review everything and
advance the application yourself.

## What it does

- Adds a floating **Autofill Education/Experience** button to any
  `*.myworkdayjobs.com` page.
- Clicking it reads your `RESUME_DATA` config, creates as many entry panels as
  you have entries, and fills each field — including the awkward ones: the
  typeahead school/field-of-study lookups, the degree-level dropdown, and the
  month/year date pickers.
- Reports what it filled and what it skipped in a toast, with detail in the
  console under `[WD-Autofill]`.

## What it deliberately does *not* do

- **Never submits.** It does not click Next, Continue, Submit, or any navigation
  button. Nothing leaves your browser without you doing it.
- **No CAPTCHA interaction** of any kind.
- **No account creation** — you must already be logged in.
- **No network requests.** The script makes none; everything runs locally. Your
  data lives only in your own copy of the script.
- **Never leaves a wrong value in place.** If it can't confirm a field got the
  value you asked for, it clears the wrong value and tells you to do that field
  by hand, rather than silently leaving incorrect data in your application.
  That last point is the whole design philosophy — see below.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (Chrome, Edge, Firefox)
   or [Violentmonkey](https://violentmonkey.github.io/).
2. Create a new script and paste in the **entire** contents of
   [`workday-autofill.user.js`](workday-autofill.user.js).
3. Edit the `RESUME_DATA` block at the top with your own history, and save.

## Configuring your data

`RESUME_DATA` is the only part you need to touch. Both lists take **any number
of entries** — the script reuses panels Workday already shows and clicks "Add"
only for the extras it needs, so one degree and two jobs works exactly as well
as three degrees and six jobs.

```js
education: [
  {
    institution: "State University",       // must match a real Workday lookup result
    degree: "Bachelor of Science",         // maps to Workday's degree LEVEL dropdown
    fieldOfStudy: "Mechanical Engineering",
    from: "08/2021",                       // MM/YYYY
    to: "05/2025",
    gpa: "3.4"                             // delete this line to leave GPA blank
  }
]
```

Notes that save you a debugging round:

- **`institution` and `fieldOfStudy` must match what Workday's own search
  returns.** These are server-side lookups, not free text. If your school comes
  back as "University of Colorado Boulder", `"CU Boulder"` will not match.
- **`degree` is a level, not a title.** Write `"Bachelor of Science"` and the
  script tries `Bachelor's Degree`, `Bachelors`, etc. — whichever variant that
  tenant uses. Master's, PhD, Associate's, and High School / GED are handled the
  same way.
- **`currentlyWorkHere: true`** makes Workday hide the end-date field, so `to`
  is ignored for that entry.
- Any value left as a string starting with `FIXME` is skipped, so you can stub
  fields you want to fill by hand.

## Scope and honest limitations

Every field lookup uses Workday's own shared component attributes
(`data-automation-id`, `data-fkit-id`) rather than visible label text or brittle
CSS paths, so it is *designed* to be tenant-independent — the same markup ships
to every employer using Workday.

That said, be clear on what has actually been proven:

- It has been **live-tested end-to-end on one employer's tenant**, with a
  two-degree / five-job history. It has not yet been run across many employers.
- Employers configure which fields exist. Missing fields (no GPA box, no
  education dates) are detected and skipped with a log line — that's expected,
  not a failure.
- The section-locating helpers (`findSectionContainer`, `getPanelsByPrefix`,
  `clickAddButton`) are the most likely place a different tenant needs a tweak.
- If something can't be confirmed, it says so instead of guessing. **Read the
  toast and give the form a visual pass before you submit.**

## Why the code is so defensive

Workday's "pick from a list" fields are not one widget — they're three, with
different DOM and different failure modes, and several of them fail *silently*.
Most of this script's complexity is scar tissue from bugs found by live testing,
and the comments document each one. The load-bearing ones:

- **Selecting an option can silently do nothing.** Clicking the `[role="option"]`
  row is a no-op; the real control is a nested radio input. Every selection is
  now verified after the fact instead of assumed.
- **Typeahead fields can commit the *wrong* option.** Typing a school name and
  pressing Enter can auto-commit a different school whose name starts the same
  way. The script reads back what actually got committed and removes it if it's
  wrong.
- **Firefox's userscript sandbox rejects `view: window`** in a synthetic
  `MouseEvent` constructor, which silently aborted *every* mouse-based selection.
  That single property cost several debugging rounds.
- **Results panels are portaled and shared.** Each field's dropdown renders
  outside its own DOM subtree, so a document-wide search for "the open dropdown"
  can hand field B the panel belonging to field A — which is how a school field
  ended up matching against a *field-of-study* result list. Panels are now
  matched to their owning field through Workday's `data-associated-widget`
  linkage.
- **Date fields can look correct and still fail validation.** Setting the value
  leaves Workday's internal validation state stale, so it keeps flagging the
  field as required. The fix is to click the field's own calendar icon and then
  click away, which makes Workday re-check the group.
- **Text you set programmatically can vanish at submit time.** Same root cause:
  the text renders, but Workday's form model never registers it, so it's gone on
  the next re-render. Every text field is now focused, filled, and blurred like a
  person would — and the script verifies the value actually stuck.

## License

MIT — see [LICENSE](LICENSE).
