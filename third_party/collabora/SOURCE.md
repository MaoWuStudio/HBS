# Windows x64 document conversion component

HBSOfficeRuntime 26.04.6.4-hbs.2 runs COConvert as a separate process.
The [engine and converter](https://github.com/CollaboraOnline/online.mirror/tree/6494cb531b8eb2076901bb04a97f9b37376150d6)
and [translations](https://gerrit.collaboraoffice.com/projects/translations/commits/8b3bd3b2a893b585b7c5b25750d2926f7799b88d)
are pinned in `hbs-source/source-lock.json` in the component archive. For translations,
clone https://gerrit.collaboraoffice.com/translations with Git and check out
`8b3bd3b2a893b585b7c5b25750d2926f7799b88d`. For the matching build script and
instructions, open `plugins/office/collabora/` at the application release tag.

The archive includes the four HBS build patches, their modified source files,
the converter make target, upstream legal files, and the original upstream SBOM.
The SBOM describes the upstream build, including files omitted during packaging.
Use `hbs-files.json` for the actual shipped inventory. The [source map](source-map.json)
maps 64 legacy cgit locations to the same engine revision. All upstream licenses
and copyright notices continue to apply. The archive also includes the editable
Liberation Sans Narrow 1.07.6 source and its license files. Its GPL version 2
terms with the font exception apply to this face despite the erroneous OFL label
in the upstream HTML inventory.

## Dictionaries

The editable dictionary data is in `share/dictionaries/` in the archive.
[Original data, per-language notices and makefiles](https://github.com/CollaboraOnline/online.mirror/tree/6494cb531b8eb2076901bb04a97f9b37376150d6/engine/dictionaries)
identify the individual upstream works. They retain their own terms, including
GPL, LGPL and MPL where indicated. For generated .idx indexes use
`idxdict -o output.idx < input.dat` with the corresponding .dat file.
The archive includes the idxdict source, build recipe and dictionary rules under
`hbs-source/engine/`. See the [upstream build rule](https://github.com/CollaboraOnline/online.mirror/blob/6494cb531b8eb2076901bb04a97f9b37376150d6/engine/solenv/gbuild/Dictionary.mk).

- HBS omits Guarani spelling data and the Indonesian and Russian hyphenation
  patterns whose licensing is unresolved in the upstream inventory. HBS removes
  the corresponding registrations from `share/registry/dictionaries.xcd`.
  The original registration generator is in `engine/dictionaries/util/mkregistry.py`.
  The Guarani thesaurus and both other spelling dictionaries remain separate.
- [Assamese](README_as_IN.txt) and [Kannada](README-kn_IN.txt) have additional
  notices from the pinned source. Preserve per-file terms, including the
  Kannada affix file's own notice. See dict-mr/COPYING and dict-ta/COPYING
  for Marathi and Tamil. The Albanian hyphenation README identifies MPL 2.0
  despite the conflicting upstream declared and concluded SBOM fields.
- The Odia .aff and .dic match the or-IN files in the
  [Mozilla-hosted Oriya dictionary](https://addons.mozilla.org/firefox/downloads/file/4270301/oriya_spell_checker-0.3.3resigned1.xpi)
  (SHA-256 d0f97f6df4019cb086ff5b0610aab6ba6d30a1b87c58df491129f06cffc296ce).
  Preserve its [copyright and LGPL notice](Odia-Copyright.txt).
  The hyphenation data has its own terms.
- Korean spelling uses [hunspell-dict-ko 0.7.92](https://github.com/spellcheck-ko/hunspell-dict-ko/tree/ae82388b38b14082f743726b903642750ce4ff2a).
  The pinned source archive is in `hbs-source/` beside the build materials.
  Follow its Makefile and LICENSE.md, including the individual data licenses.
  The Office tree records a subsequent edit to ko_KR.dic on 2024-08-21.
  Use the exact edited data in share/dictionaries/dict-ko/ and its README,
  as the earlier tag predates that edit.
