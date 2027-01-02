// This file lives in /api, which is a special folder Vercel recognizes -
// anything in here automatically becomes a small backend function, callable
// at /api/search-people from the React app.
//
// WHAT THIS DOES: given a partial name typed into a search box, asks
// Supabase for people whose name contains that text, and returns a short
// list of matches (used for both live search and disambiguating duplicate
// names, like the multiple "Nicholson" results you saw in find_path.py).
//
// UPDATE: now also returns `descriptor` (a short Wikidata-derived phrase
// like "American actor" or "footballer") so the frontend can show which
// same-named person is which -- e.g. "James Brown (singer)" vs.
// "James Brown (footballer)".
//
// UPDATE: matching used to require the WHOLE typed string to appear as one
// continuous substring in the stored name. That silently broke on anyone
// with a middle initial - "Robert Brown" never matched "Robert K. Brown"
// (the "K." sits in between, so "Robert Brown" never occurs as one block),
// and "Robert K Brown" (no period) never matched it either, for the same
// reason. Now the query is split into individual words, and each word just
// has to appear SOMEWHERE in the name, in any order - "Robert", "K", and
// "Brown" each independently match "Robert K. Brown" (since "K" is itself
// a substring of "K."), so both the missing-middle-initial and the
// missing-period cases resolve correctly without any special-case
// punctuation handling.
//
// UPDATE: matching used to miss anyone with an accented name unless the
// accent was typed exactly right - searching "Celine Dion" (no accent)
// found nothing, because the stored name is "Céline Dion" (with an
// accent) and a plain substring match is accent-sensitive. Postgres has
// an unaccent() function that fixes this, but PostgREST's ilike filter
// (the *word* syntax below) operates directly on a column and can't wrap
// that column in a function through the query string. So the fix has two
// sides: a generated column `name_unaccent` was added to the people table
// (Postgres keeps it automatically in sync with `name`, including for
// future imports - no extra pipeline work needed), and this file now (1)
// strips accents from the typed-in query the same way before building the
// filter, and (2) searches `name_unaccent` instead of `name`. Both sides
// end up accent-free, so "Celine Dion" and "René Angélil" now match
// correctly regardless of whether the person typing includes the accent.
//
// UPDATE: was querying the raw `people` table, which includes rows with
// zero connections - e.g. the large intentional "seed batch" imported
// across many unrelated fields (philosophers, athletes, etc.) that
// deliberately isn't connected to anything yet, plus a handful of
// leftover wrong-QID rows from past data-integrity fixes (their real
// connections got moved to the correct person, but the wrong row itself
// is kept permanently per the never-delete policy, rather than deleted).
// Neither type belongs in a user-facing search result, since selecting
// them could never actually find a path to anyone. Now queries the
// `people_with_connections` view instead, which pre-filters to only
// people who have at least one row in `connections` - the underlying
// `people` rows themselves are completely unaffected, this only changes
// what's selectable from the search box. The view also exposes
// `name_unaccent` (alongside the other columns) so the accent-insensitive
// search above still works on the filtered result set.
//
// UPDATE: a same-WORD (not same-name) collision could silently bury a
// real match outside the top `limit`. The substring-word search matches
// anyone whose name CONTAINS a searched word, not just people named
// exactly that - searching "Kennedy" matches John F. Kennedy, Robert F.
// Kennedy, Ted Kennedy, Caroline Kennedy, etc., alongside the MTV
// VJ/actress whose entire real name is just "Kennedy". Since results
// are capped at `limit=10` and ordered by fame_score, any of those far
// more famous same-surname people could rank above her and push her
// off the list entirely - and since her name IS that one shared word
// (unlike "Robert Kennedy", which has other words to anchor it), she's
// especially exposed to this: effectively every other Kennedy outranks
// her on fame_score alone. This hits hardest for single-word names, but
// isn't exclusive to them - any name that's also a common substring of
// more-famous people's names is at risk. Now runs a second, exact-match
// query in parallel (name_unaccent equals the full typed query,
// case-insensitive) and merges it into the substring results, with the
// exact match(es) moved to the front and de-duplicated by id. This
// guarantees that typing a person's real name in full always surfaces
// them, regardless of how many unrelated people share a word with it.
//
// UPDATE: initialed names are now findable however they are typed. Names
// are stored in different styles - "J. J. Watt" (dots and spaces),
// "J.R.R. Tolkien" (dots, no spaces), "JD Vance" / "DJ Khaled" (joined
// capitals) - and a plain substring match treated each style as a
// different string, so "JJ Watt" never found "J. J. Watt", and "J.J.
// Watt" never found "J. J. Watt" either. Stored names are NOT changed.
// Instead the typed query is normalized: periods become spaces, and any
// run of single letters ("J J", "J.J.", "J. R. R.") is joined into one
// initials token ("JJ", "JRR"). Each short letters-only token (2-3
// letters, e.g. "jj", "jd", "dj", "jrr") is then matched against every
// storage style at once - joined ("jj"), dots ("j.j"), dots + spaces
// ("j. j"), and spaces ("j j") - so all of "JJ Watt", "J J Watt",
// "J.J. Watt" and "J. J. Watt" find the same person, and the same goes
// for every other initialed name. The exact-match query below gets the
// same treatment, so a fully typed initialed name is always surfaced.
//
// UPDATE: the exact-match query timed out for ordinary names that merely
// contain short words. "jo el sonnier" has two 2-letter words, and each was
// expanded into 6 initials spellings, so the exact-match filter grew to 36
// case-insensitive patterns checked against every person (about 3 seconds on
// the live database, over the 3 second limit for the site's key, so the
// search box showed "Search is slow right now"). Now the exact-match query
// always expands tokens that clearly look like initials: typed as separate
// letters or with dots ("J. J.", "J.R.R.", "K"), or typed in capitals ("JJ",
// "JD", "DJ", "AJ"). Any OTHER short word (typed in normal or lower case,
// like "jj", "jo", "el") is expanded only for the FIRST such word in the
// query, so "jj watt" in lower case still works exactly as before (6 spellings)
// while "jo el sonnier" expands just "jo" (6 patterns, not 36). The number of
// exact-match patterns is also capped at 24.

// UPDATE: wrestlers can now be found by an old ring name. The table
// `person_aliases` (and its view `people_alias_search`, which only shows
// people who have connections) holds each wrestler's other ring names, e.g.
// "Brett Hart" finds Barry Horowitz. This is a third query run in parallel
// with the two above. Name matches always come first: an exact name, then an
// exact ring name, then name substrings, and ring-name substrings last. A
// one-word ring name (e.g. "Scorpio") is only used when it is typed in full,
// so a common word never pulls in a wrestler. The person is shown with their
// normal name; the description gets "aka <ring name> -" in front so it is
// clear why they matched. If this query fails for any reason it is ignored
// and the search works exactly as before.
//
// Strips diacritics (accent marks) from a string using the same
// decomposition approach as Postgres's unaccent(): NFD normalization
// splits an accented character into its base letter plus a separate
// combining-accent character, then the accent characters are removed,
// leaving just the base letters.
function stripAccents(str) {
  return str.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Turns the typed query into search tokens. Periods count as word breaks
// ("J.J.Watt" -> "J J Watt"), then any run of consecutive single letters is
// joined into one token ("J J" -> "JJ", "J R R" -> "JRR", "B o B" -> "BoB").
// A lone single letter ("K" in "Robert K Brown") stays as it is.
function buildTokens(rawQuery) {
  const parts = stripAccents(rawQuery).replace(/\./g, ' ').split(/\s+/).filter(Boolean);
  const tokens = [];
  // Tokens that look like initials (see the exact-match UPDATE note above).
  const initials = new Set();
  let run = [];
  const flush = () => {
    if (run.length) {
      const joined = run.join('');
      tokens.push(joined);
      initials.add(joined);
      run = [];
    }
  };
  for (const p of parts) {
    if (/^[A-Za-z]$/.test(p)) {
      run.push(p);
    } else {
      flush();
      tokens.push(p);
      if (/^[A-Z]{2,3}$/.test(p) && !ROMAN_SUFFIX.test(p)) initials.add(p);
    }
  }
  flush();
  tokens.initials = initials;
  return tokens;
}

// Name suffixes like "III" are never stored as initials ("I. I. I."), so they
// are never expanded in the exact-match query.
const ROMAN_SUFFIX = /^(ii|iii|iv)$/i;

function unique(list) {
  return [...new Set(list)];
}

// A short letters-only token might be initials. These are the ways initials
// can be stored inside a name (used as substrings): "jj", "j.j", "j. j", "j j".
function substringVariants(tok) {
  if (!/^[A-Za-z]{2,3}$/.test(tok)) return [tok];
  const l = tok.split('');
  return unique([tok, l.join('.'), l.join('. '), l.join(' ')]);
}

// Same idea for the exact-match query, where the whole name must match, so
// the trailing period variants ("j.j." in "J.J. Watt") are included too.
function exactVariants(tok) {
  if (/^[A-Za-z]$/.test(tok)) return [tok, `${tok}.`];
  if (!/^[A-Za-z]{2,3}$/.test(tok)) return [tok];
  const l = tok.split('');
  return unique([
    tok,
    `${l.join('.')}.`,
    l.join('.'),
    `${l.join('. ')}.`,
    l.join('. '),
    l.join(' '),
  ]);
}

// PostgREST filter for the substring search: every token must match, and a
// token that could be initials may match any of its stored styles.
function buildAndConditions(tokens, column = 'name_unaccent') {
  return tokens
    .map((tok) => {
      const variants = substringVariants(tok).map(
        (v) => `${column}.ilike.*${encodeURIComponent(v)}*`
      );
      return variants.length === 1 ? variants[0] : `or(${variants.join(',')})`;
    })
    .join(',');
}

// Every full-name spelling the exact-match query should accept (capped so
// the URL stays short). The original typed text is always included first.
function buildExactValues(trimmedQuery, tokens) {
  let combos = [[]];
  let otherShortExpanded = false; // only one non-obvious short word is expanded
  for (const tok of tokens) {
    const isInitials = tokens.initials && tokens.initials.has(tok);
    let expand = isInitials;
    if (!isInitials && !ROMAN_SUFFIX.test(tok) && /^[A-Za-z]{2,3}$/.test(tok) && !otherShortExpanded) {
      expand = true;
      otherShortExpanded = true;
    }
    const next = [];
    for (const c of combos) {
      const variants = expand ? exactVariants(tok) : [tok];
      for (const v of variants) next.push([...c, v]);
    }
    combos = next.slice(0, 24);
  }
  return unique([stripAccents(trimmedQuery), ...combos.map((c) => c.join(' '))]);
}

export default async function handler(req, res) {
  const { q } = req.query;

  if (!q || q.trim().length < 2) {
    return res.status(200).json({ matches: [] });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;

  const trimmedQuery = q.trim();

  // Accent-stripped, period-normalized words (initial runs joined).
  const tokens = buildTokens(trimmedQuery);
  if (tokens.length === 0) {
    return res.status(200).json({ matches: [] });
  }

  // Require every token to appear somewhere in the name (order-independent);
  // tokens that could be initials also match the dotted/spaced storage styles.
  const andConditions = buildAndConditions(tokens);

  const substringUrl = `${SUPABASE_URL}/rest/v1/people_with_connections?select=id,name,fame_score,descriptor&and=(${andConditions})&order=fame_score.desc.nullslast&limit=10`;

  // Exact match (case/accent-insensitive) on the whole typed query, in each
  // way initials might be stored -
  // always fetched regardless of fame_score, so a real person never
  // gets buried under more-famous people who merely share a word with
  // their name. A small cap keeps the response bounded just in case.
  const exactConditions = buildExactValues(trimmedQuery, tokens)
    .map((v) => `name_unaccent.ilike.${encodeURIComponent(v)}`)
    .join(',');
  const exactUrl = `${SUPABASE_URL}/rest/v1/people_with_connections?select=id,name,fame_score,descriptor&or=(${exactConditions})&order=fame_score.desc.nullslast&limit=5`;

  // Ring-name matches (same token rules, against alias_unaccent).
  const aliasUrl = `${SUPABASE_URL}/rest/v1/people_alias_search?select=id,name,fame_score,descriptor,alias,alias_unaccent,is_single&and=(${buildAndConditions(tokens, 'alias_unaccent')})&order=fame_score.desc.nullslast&limit=20`;
  const typedFull = tokens.join(' ').toLowerCase();

  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
  };

  try {
    const [substringResp, exactResp, aliasResp] = await Promise.all([
      fetch(substringUrl, { headers }),
      fetch(exactUrl, { headers }),
      fetch(aliasUrl, { headers }).catch(() => null),
    ]);

    if (!substringResp.ok) {
      const text = await substringResp.text();
      return res.status(500).json({ error: `Supabase error: ${text}` });
    }
    if (!exactResp.ok) {
      const text = await exactResp.text();
      return res.status(500).json({ error: `Supabase error: ${text}` });
    }

    const substringMatches = await substringResp.json();
    const exactMatches = await exactResp.json();

    // Exact matches first, then substring matches, de-duplicated by id
    // (a person can legitimately appear in both result sets).
    // Ring-name matches: a failed query is ignored. One-word ring names count
    // only when typed in full.
    let aliasMatches = [];
    if (aliasResp && aliasResp.ok) {
      try {
        const rows = await aliasResp.json();
        aliasMatches = rows
          .filter((r) => !r.is_single || stripAccents(r.alias_unaccent || '').replace(/\./g, ' ').trim() === typedFull)
          .map((r) => ({
            id: r.id,
            name: r.name,
            fame_score: r.fame_score,
            descriptor: `aka ${r.alias} - ${r.descriptor || ''}`.trim(),
            _exact: stripAccents(r.alias_unaccent || '').trim() === typedFull,
          }));
      } catch (e) {
        aliasMatches = [];
      }
    }
    const aliasExact = aliasMatches.filter((m) => m._exact);
    const aliasLoose = aliasMatches.filter((m) => !m._exact);

    const seen = new Set();
    const matches = [];
    for (const person of [...exactMatches, ...aliasExact, ...substringMatches, ...aliasLoose]) {
      if (seen.has(person.id)) continue;
      seen.add(person.id);
      matches.push(person);
    }

    return res.status(200).json({ matches: matches.slice(0, 10).map(({ _exact, ...m }) => m) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
