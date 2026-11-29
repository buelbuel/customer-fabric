package integration

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/customer-fabric/customer-fabric/backend/internal/platform"
	"github.com/customer-fabric/customer-fabric/backend/internal/profiles"
)

// candidates summarizes an attribute's explanation as source=value in rank order; * marks the selected
// value and a withdrawal shows as source=-.
func candidates(r profiles.Resolution) string {
	out := ""
	for i, c := range r.Candidates {
		if i > 0 {
			out += ","
		}
		value := string(c.Value)
		if c.Withdrawn {
			value = "-"
		}
		out += c.Source + "=" + value
		if c.Selected {
			out += "*"
		}
	}
	return out
}

// A Customer 360 built from three synthetic sources: Salesforce (console), Shopify (importer) and an ERP
// (loyalty). A trusted customer number unites their records retroactively. Conflicting values stay with
// their sources, and every attribute explains its rule, conflict and ranked contributions with times.
// Policy changes, source updates, withdrawals and an identity correction each give consistent results.
func TestCustomer360FromThreeSources(t *testing.T) {
	s := setup(t)
	if _, err := s.pool.Exec(context.Background(), `INSERT INTO sources(name) VALUES('loyalty')`); err != nil {
		t.Fatal(err)
	}
	h, err := platform.NewAPI(platform.Store{Pool: s.pool}, platform.Config{Mode: "development", OperatorToken: viewOperator,
		Tokens: map[string]string{"console": tokenA, "importer": tokenB, "loyalty": tokenC}})
	if err != nil {
		t.Fatal(err)
	}
	s.h = h
	salesforce, shopify, erp := tokenA, tokenB, tokenC
	// This scenario lets the operator see every attribute from every source; the disclosure tests
	// below narrow it.
	for _, path := range []string{"display_name", "email", "tier", "order_count", "last_order_at", "billing_city"} {
		s.disclose(path, "console", "importer", "loyalty")
	}

	// Records arrive before anyone has configured how to recognise them.
	sf := s.record(salesforce, `{"set":{"display_name":"Ada Lovelace","email":"ada@example.test","tier":"gold"},
		"identifiers":[{"namespace":"crm_contact","value":"003SYNTH0001"},{"namespace":"customer_number","value":"C-2001"}]}`)
	shop := s.record(shopify, `{"set":{"display_name":"Ada L.","email":"ada.l@example.test","order_count":"3","last_order_at":"2026-10-01"},
		"identifiers":[{"namespace":"shop_customer","value":"gid-7001"},{"namespace":"customer_number","value":"C-2001"}]}`)
	ledger := s.record(erp, `{"set":{"display_name":"LOVELACE, ADA","billing_city":"Berlin","tier":"standard"},
		"identifiers":[{"namespace":"erp_debtor","value":"D-55001"},{"namespace":"customer_number","value":"C-2001"}]}`)
	other := s.record(shopify, `{"set":{"display_name":"Grace H."},"identifiers":[{"namespace":"customer_number","value":"C-2002"}]}`)
	s.reconcile()
	if c := s.customer(shop); c.ID != shop {
		t.Fatal("records united before a trusted key was declared")
	}

	// The governance admin trusts the customer number from all three sources; existing records unite.
	trustKey(t, s.h, viewOperator, "customer_number", "console", "importer", "loyalty")
	s.reconcile()
	c := s.customer(ledger)
	if c.ID != sf || len(c.Records) != 3 || !slices.Contains(c.Aliases, shop) || !slices.Contains(c.Aliases, ledger) || len(c.Identifiers) != 6 {
		t.Fatalf("customer %s aliases %v records %d identifiers %d", c.ID, c.Aliases, len(c.Records), len(c.Identifiers))
	}
	if g := s.customer(other); g.ID != other || len(g.Records) != 1 {
		t.Fatal("an unrelated customer was merged")
	}

	// Without a policy, the earliest value still held wins, and disagreement is explicit.
	name := c.Resolution["display_name"]
	if name.Rule != profiles.RuleEarliestHeld || !name.Conflict ||
		candidates(name) != `console="Ada Lovelace"*,importer="Ada L.",loyalty="LOVELACE, ADA"` {
		t.Fatalf("display_name %s %v %s", name.Rule, name.Conflict, candidates(name))
	}
	for _, k := range name.Candidates {
		if k.ContributedAt.IsZero() || k.UpdatedAt.IsZero() || k.Record == "" {
			t.Fatalf("candidate without provenance: %+v", k)
		}
	}
	if string(c.Attributes["display_name"]) != `"Ada Lovelace"` || c.ResolvedFrom["display_name"] != sf {
		t.Fatalf("resolved %s from %s", c.Attributes["display_name"], c.ResolvedFrom["display_name"])
	}
	// A value only one source holds is not a conflict.
	if city := c.Resolution["billing_city"]; city.Conflict || candidates(city) != `loyalty="Berlin"*` {
		t.Fatalf("billing_city %+v", city)
	}
	// Every resolved attribute is explained, and the explanation leads with the resolved value.
	for path, value := range c.Attributes {
		r, ok := c.Resolution[path]
		if !ok || !r.Candidates[0].Selected || string(r.Candidates[0].Value) != string(value) || r.Candidates[0].Record != c.ResolvedFrom[path] {
			t.Fatalf("%s explained as %+v, resolved %s", path, r, value)
		}
	}

	// A source credential's development read never carries the explanation, which names the policies.
	if w := s.request("GET", "/v1/profiles/"+sf, "", "", salesforce, ""); w.Code != 200 || strings.Contains(w.Body.String(), `"resolution"`) {
		t.Fatalf("source read: %d %s", w.Code, w.Body.String())
	}

	// The ERP is the system of record for tier: a source priority policy says so.
	s.expect(s.operatorCall("PUT", "/v1/operator/attribute-resolution-policies/tier", `{"strategy":"source_priority","source_priority":["loyalty","console"]}`), 200)
	c = s.customer(sf)
	if tier := c.Resolution["tier"]; tier.Rule != "source_priority" || !slices.Equal(tier.SourcePriority, []string{"loyalty", "console"}) ||
		candidates(tier) != `loyalty="standard"*,console="gold"` || string(c.Attributes["tier"]) != `"standard"` {
		t.Fatalf("tier %+v resolved %s", tier, c.Attributes["tier"])
	}

	// Email follows the most recent update; Shopify's change of address then wins.
	s.expect(s.operatorCall("PUT", "/v1/operator/attribute-resolution-policies/email", `{"strategy":"most_recent"}`), 200)
	s.expect(s.patch(shopify, shop, `{"set":{"email":"ada.new@example.test"}}`, s.recordVersion(shop)), 200)
	c = s.customer(sf)
	if email := c.Resolution["email"]; email.Rule != "most_recent" || candidates(email) != `importer="ada.new@example.test"*,console="ada@example.test"` {
		t.Fatalf("email %s", candidates(email))
	}

	// Salesforce withdraws its display name: Shopify's held value takes over and the withdrawal stays visible.
	s.expect(s.patch(salesforce, sf, `{"remove":["display_name"]}`, s.recordVersion(sf)), 200)
	c = s.customer(sf)
	if name = c.Resolution["display_name"]; candidates(name) != `importer="Ada L."*,loyalty="LOVELACE, ADA",console=-` ||
		string(c.Attributes["display_name"]) != `"Ada L."` {
		t.Fatalf("after withdrawal %s", candidates(name))
	}

	// An identity reviewer corrects the ERP link: the ERP record leaves with its values, and the
	// customer's attributes and explanations no longer include them.
	removed := 0
	for _, l := range s.identityHistory(ledger).Links {
		if l.RemovedAt == nil && slices.Contains(l.Profiles[:], ledger) {
			s.expect(s.operatorCall("POST", "/v1/operator/profile-links/"+l.ID+"/remove", `{"reference":"TICKET-360"}`), 200)
			removed++
		}
	}
	if removed == 0 {
		t.Fatal("no active link for the ERP record")
	}
	s.reconcile()
	c = s.customer(sf)
	if c.ID != sf || len(c.Records) != 2 || slices.Contains(c.Aliases, ledger) {
		t.Fatalf("after correction %s aliases %v", c.ID, c.Aliases)
	}
	if _, ok := c.Attributes["billing_city"]; ok {
		t.Fatal("a separated record's value stayed in the customer")
	}
	if _, ok := c.Resolution["billing_city"]; ok {
		t.Fatal("a separated record's value stayed in the explanation")
	}
	if tier := c.Resolution["tier"]; candidates(tier) != `console="gold"*` || string(c.Attributes["tier"]) != `"gold"` {
		t.Fatalf("tier after correction %s", candidates(tier))
	}
	if e := s.customer(ledger); e.ID != ledger || len(e.Records) != 1 || string(e.Attributes["billing_city"]) != `"Berlin"` {
		t.Fatalf("the ERP record after correction: %+v", e)
	}
	// Source values were never rewritten by unification or correction.
	if s.recordVersion(ledger) != 1 {
		t.Fatal("unification changed a source record")
	}
}
