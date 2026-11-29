package profiles

import (
	"encoding/json"
	"maps"
	"slices"
	"testing"
	"time"
)

// unified builds a resolved customer from source records: each record's values contribute in record
// order (earlier records contributed earlier), resolved without policies, with one provenance entry per
// value.
func unified(records ...SourceRecord) Customer {
	c := Customer{Attributes: map[string]json.RawMessage{}, ResolvedFrom: map[string]string{}, Resolution: map[string]Resolution{}, Records: records}
	byPath := map[string][]Contribution{}
	for i, r := range records {
		for path, value := range r.Attributes {
			at := time.Unix(int64(i+1), 0)
			byPath[path] = append(byPath[path], Contribution{Record: r.ID, Source: r.Source, Value: value, ContributedAt: at, UpdatedAt: at})
			c.Provenance = append(c.Provenance, Decision{ProfileID: r.ID, Path: path, Source: r.Source, At: at, Outcome: "accepted", Rule: "source-record"})
		}
	}
	for path, list := range byPath {
		if chosen, ok := Resolve(nil, list); ok {
			c.Attributes[path], c.ResolvedFrom[path] = chosen.Value, chosen.Record
		}
		c.Resolution[path] = Explain(nil, list)
	}
	return c
}

func record(id, source string, attrs map[string]string) SourceRecord {
	r := SourceRecord{ID: id, Source: source, Version: 1, Attributes: map[string]json.RawMessage{}}
	for path, value := range attrs {
		r.Attributes[path] = json.RawMessage(value)
	}
	return r
}

func TestDiscloseDeniesByDefault(t *testing.T) {
	c := unified(record("r1", "crm", map[string]string{"tier": `"gold"`}), record("r2", "shop", map[string]string{"tier": `"silver"`}))
	for name, g := range map[string]Governance{
		"no definition or policy": {Definitions: map[string]AttributeDefinition{}, Policies: map[string]AccessPolicy{}},
		"definition only":         {Definitions: map[string]AttributeDefinition{"tier": {Path: "tier"}}, Policies: map[string]AccessPolicy{}},
		"other reader":            {Definitions: map[string]AttributeDefinition{"tier": {Path: "tier"}}, Policies: map[string]AccessPolicy{"tier": {Readers: []Reader{ReaderSegmentation}, Sources: []string{"crm", "shop"}}}},
		"revoked":                 {Definitions: map[string]AttributeDefinition{"tier": {Path: "tier"}}, Policies: map[string]AccessPolicy{"tier": {Readers: []Reader{}, Sources: []string{"crm", "shop"}}}},
	} {
		d := Disclose(c, ReaderOperator, g)
		if len(d.Attributes)+len(d.ResolvedFrom)+len(d.Resolution)+len(d.Provenance) != 0 || len(d.Records[0].Attributes)+len(d.Records[1].Attributes) != 0 {
			t.Errorf("%s disclosed %+v", name, d)
		}
	}
}

func TestDiscloseWithholdsAnUnauthorizedWinnerWhole(t *testing.T) {
	c := unified(record("r1", "crm", map[string]string{"name": `"Ada"`}), record("r2", "shop", map[string]string{"name": `"Ada L."`}))
	d := Disclose(c, ReaderOperator, governed([]string{"shop"}, "name"))
	if _, ok := d.Attributes["name"]; ok || len(d.Resolution) != 0 || len(d.Provenance) != 0 || len(d.Records[1].Attributes) != 0 {
		t.Fatalf("a lower-ranked value stood in for a hidden winner: %+v", d)
	}
	// The input is never modified.
	if string(c.Attributes["name"]) != `"Ada"` || len(c.Records[1].Attributes) != 1 {
		t.Fatal("Disclose changed its input")
	}
}

func TestDiscloseHidesConflictsAndPrioritiesOfHiddenSources(t *testing.T) {
	c := unified(record("r1", "crm", map[string]string{"tier": `"gold"`}), record("r2", "erp", map[string]string{"tier": `"standard"`}))
	r := c.Resolution["tier"]
	r.Rule, r.SourcePriority = "source_priority", []string{"crm", "erp"}
	c.Resolution["tier"] = r
	d := Disclose(c, ReaderOperator, governed([]string{"crm"}, "tier"))
	shown := d.Resolution["tier"]
	if shown.Conflict || len(shown.Candidates) != 1 || shown.Candidates[0].Source != "crm" || !slices.Equal(shown.SourcePriority, []string{"crm"}) {
		t.Fatalf("explanation leaked a hidden source: %+v", shown)
	}
	if len(d.Records[1].Attributes) != 0 || len(d.Provenance) != 1 || d.Provenance[0].Source != "crm" {
		t.Fatalf("records or provenance leaked: %+v", d)
	}
}

// The unified read and the governed customer view disclose the same values for the same records and
// governance: they share one disclosure rule.
func TestDiscloseAgreesWithTheGovernedView(t *testing.T) {
	g := governed([]string{"crm", "erp"}, "tier", "plan")
	g.Policies["plan"] = AccessPolicy{Path: "plan", Revision: 1, Readers: []Reader{ReaderOperator}, Sources: []string{"crm"}}
	attrs := map[string]map[string]string{"crm": {"tier": `"gold"`, "plan": `"pro"`, "nickname": `"A"`}, "erp": {"tier": `"silver"`, "plan": `"basic"`}}
	// crm contributes first, so it wins every attribute both hold.
	c := unified(record("profile-a", "crm", attrs["crm"]), record("profile-b", "erp", attrs["erp"]))
	d := Disclose(c, ReaderOperator, g)
	view := BuildCustomerView("anchor", ReaderOperator, []LinkedRecord{linkedRecord("a", "crm", attrs["crm"]), linkedRecord("b", "erp", attrs["erp"])}, g)
	fromView := map[string][]string{}
	for _, a := range view.Attributes {
		for _, v := range a.Values {
			fromView[a.Path] = append(fromView[a.Path], v.Source+"="+string(v.Value))
		}
	}
	fromRead := map[string][]string{}
	for _, r := range d.Records {
		for path, value := range r.Attributes {
			fromRead[path] = append(fromRead[path], r.Source+"="+string(value))
		}
	}
	for _, m := range []map[string][]string{fromView, fromRead} {
		for path := range m {
			slices.Sort(m[path])
		}
	}
	if !maps.EqualFunc(fromView, fromRead, slices.Equal) {
		t.Fatalf("governed view %v, unified read %v", fromView, fromRead)
	}
}
