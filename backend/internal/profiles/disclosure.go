package profiles

import (
	"encoding/json"
	"time"
)

// Disclose returns a reader-scoped view of a unified customer under the attribute access policies
// (ADR 0018). Identity resolution decides which records belong together and attribute resolution the
// canonical ranking; Disclose decides only what reader sees, and never changes either. It denies by
// default: a contribution is visible only if its attribute is defined and the current policy names both
// the reader and the record's source.
//
// The view is a function of the visible contributions alone, so nothing hidden can be inferred from it:
//   - each attribute is resolved over the visible contributions, in the canonical ranking, and the view
//     is labelled with its reader; it is the value this reader may see, not a claim about the canonical
//     winner, which may come from a source the reader cannot see;
//   - explanations list, compare and name only visible contributions and sources;
//   - record and provenance values are the visible ones; provenance must also belong to a record whose
//     source the reader may see;
//   - a record's updated_at is its latest visible contribution change, or its creation; its version,
//     which counts every write, is omitted; the customer's updated_at follows its records.
//
// Customer and record IDs, creation times and source identifiers are identity data and stay visible.
func Disclose(c Customer, reader Reader, g Governance) Customer {
	out := c
	out.Reader = reader
	source := map[string]string{}
	for _, r := range c.Records {
		source[r.ID] = r.Source
	}
	visible := func(src, path string) bool { return src != "" && g.discloses(reader, src, path) }
	out.Attributes, out.ResolvedFrom, out.Resolution = map[string]json.RawMessage{}, map[string]string{}, map[string]Resolution{}
	latest := map[string]time.Time{}
	for path, r := range c.Resolution {
		shown := Resolution{Rule: r.Rule, Candidates: []Candidate{}}
		for _, s := range r.SourcePriority {
			if visible(s, path) {
				shown.SourcePriority = append(shown.SourcePriority, s)
			}
		}
		distinct := map[string]bool{}
		for _, k := range r.Candidates {
			if !visible(k.Source, path) || !visible(source[k.Record], path) {
				continue
			}
			// Candidates arrive in canonical rank order, live before withdrawn, so the first visible live
			// one is this reader's value.
			k.Selected = len(shown.Candidates) == 0 && !k.Withdrawn
			shown.Candidates = append(shown.Candidates, k)
			if !k.Withdrawn {
				distinct[compactJSON(k.Value)] = true
			}
			if k.UpdatedAt.After(latest[k.Record]) {
				latest[k.Record] = k.UpdatedAt
			}
		}
		if len(shown.Candidates) == 0 {
			continue
		}
		shown.Conflict = len(distinct) > 1
		out.Resolution[path] = shown
		if first := shown.Candidates[0]; first.Selected {
			out.Attributes[path], out.ResolvedFrom[path] = first.Value, first.Record
		}
	}
	out.UpdatedAt = time.Time{}
	out.Records = make([]SourceRecord, 0, len(c.Records))
	for _, r := range c.Records {
		shown := r
		shown.Version = 0
		shown.Attributes = map[string]json.RawMessage{}
		for path, value := range r.Attributes {
			if visible(r.Source, path) {
				shown.Attributes[path] = value
			}
		}
		shown.UpdatedAt = r.CreatedAt
		if t, ok := latest[r.ID]; ok && t.After(shown.UpdatedAt) {
			shown.UpdatedAt = t
		}
		if shown.UpdatedAt.After(out.UpdatedAt) {
			out.UpdatedAt = shown.UpdatedAt
		}
		out.Records = append(out.Records, shown)
	}
	out.Provenance = make([]Decision, 0, len(c.Provenance))
	for _, d := range c.Provenance {
		if visible(d.Source, d.Path) && visible(source[d.ProfileID], d.Path) {
			out.Provenance = append(out.Provenance, d)
		}
	}
	if len(out.Resolution) == 0 {
		out.Resolution = nil
	}
	return out
}

// VisiblePaths are the attributes reader may see from source, so a governed read loads only their
// provenance.
func (g Governance) VisiblePaths(reader Reader, source string) []string {
	paths := []string{}
	for path := range g.Definitions {
		if source != "" && g.discloses(reader, source, path) {
			paths = append(paths, path)
		}
	}
	return paths
}
