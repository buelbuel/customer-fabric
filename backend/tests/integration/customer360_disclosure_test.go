package integration

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/customer-fabric/customer-fabric/backend/internal/platform"
	"github.com/customer-fabric/customer-fabric/backend/internal/profiles"
)

// threeSources is a suite whose sources are console (Salesforce), importer (Shopify) and loyalty (ERP).
func threeSources(t *testing.T) *suite {
	t.Helper()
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
	return s
}

// operatorRead is the raw operator read of a unified customer and its decoded form.
func (s *suite) operatorRead(id string) (string, profiles.Customer) {
	s.t.Helper()
	w := s.request("GET", "/v1/operator/profiles/"+id, "", "", viewOperator, "")
	s.expect(w, 200)
	var c profiles.Customer
	if err := json.Unmarshal(w.Body.Bytes(), &c); err != nil {
		s.t.Fatal(err)
	}
	return w.Body.String(), c
}

// pathAnywhere reports whether path appears in any attribute-bearing field of the read.
func pathAnywhere(c profiles.Customer, path string) bool {
	_, resolved := c.Attributes[path]
	_, from := c.ResolvedFrom[path]
	_, explained := c.Resolution[path]
	in := resolved || from || explained
	for _, r := range c.Records {
		if _, ok := r.Attributes[path]; ok {
			in = true
		}
	}
	for _, d := range c.Provenance {
		if d.Path == path {
			in = true
		}
	}
	return in
}

// The operator Customer 360 read discloses only what the attribute access policies permit
// (ADR 0018). The profile_reader role permits the call, never the data. The read is reader-scoped:
// each attribute is resolved over the visible contributions in the canonical ranking, labelled with its
// reader, so nothing hidden is presented as canonical and nothing hidden can be inferred from values,
// candidates, conflict flags, source priorities, provenance or write times.
func TestCustomer360DisclosesOnlyPermittedValues(t *testing.T) {
	s := threeSources(t)
	trustKey(t, s.h, viewOperator, "customer_number", "console", "importer", "loyalty")
	sf := s.record(tokenA, `{"set":{"display_name":"Ada Lovelace","tier":"gold","email":"ada@example.test","loyalty_points":"20","nickname":"Countess"},
		"identifiers":[{"namespace":"customer_number","value":"C-3001"}]}`)
	shop := s.record(tokenB, `{"set":{"display_name":"Ada L.","email":"ada.l@example.test","order_count":"3","loyalty_points":"10"},
		"identifiers":[{"namespace":"customer_number","value":"C-3001"}]}`)
	erp := s.record(tokenC, `{"set":{"display_name":"LOVELACE, ADA","tier":"standard","billing_city":"Berlin","loyalty_points":"30"},
		"identifiers":[{"namespace":"customer_number","value":"C-3001"}]}`)
	s.reconcile()

	// Nothing is governed yet: the role alone discloses no attribute at all.
	body, c := s.operatorRead(shop)
	if c.ID != sf || len(c.Records) != 3 || len(c.Attributes) != 0 || len(c.Resolution) != 0 || len(c.Provenance) != 0 {
		t.Fatalf("ungoverned attributes were disclosed: %s", body)
	}
	for _, r := range c.Records {
		if len(r.Attributes) != 0 {
			t.Fatalf("record values were disclosed without a policy: %s", body)
		}
	}

	// display_name: the canonical winner is Salesforce's, which the policy does not name. The reader sees
	// the visible values resolved among themselves, never Salesforce's.
	s.disclose("display_name", "importer", "loyalty")
	// tier: only Salesforce may be shown, so the ERP's competing value and the conflict stay hidden.
	s.disclose("tier", "console")
	// email: governed for segmentation only, never for operators.
	s.expect(s.request("POST", "/v1/operator/attributes/email", `{"type":"string"}`, "", viewOperator, ""), 201)
	s.expect(s.request("POST", "/v1/operator/attributes/email/access", `{"readers":["segmentation"],"sources":["console","importer"]}`, "", viewOperator, ""), 201)
	// billing_city: defined but without any policy.
	s.expect(s.request("POST", "/v1/operator/attributes/billing_city", `{"type":"string"}`, "", viewOperator, ""), 201)
	// order_count: visible from Shopify, revoked later.
	s.disclose("order_count", "importer")
	// loyalty_points: the ERP leads by source priority; Shopify's value is hidden, Salesforce's shown.
	s.disclose("loyalty_points", "loyalty", "console")
	s.expect(s.operatorCall("PUT", "/v1/operator/attribute-resolution-policies/loyalty_points", `{"strategy":"source_priority","source_priority":["loyalty","importer","console"]}`), 200)
	// nickname stays undefined.

	body, c = s.operatorRead(sf)
	for _, hidden := range []string{"email", "billing_city", "nickname"} {
		if pathAnywhere(c, hidden) || strings.Contains(body, `"`+hidden+`"`) {
			t.Fatalf("%s was disclosed: %s", hidden, body)
		}
	}
	if c.Reader != profiles.ReaderOperator {
		t.Fatalf("the read is not labelled with its reader: %s", body)
	}
	if name := c.Resolution["display_name"]; string(c.Attributes["display_name"]) != `"Ada L."` || c.ResolvedFrom["display_name"] != shop || !name.Conflict ||
		candidates(name) != `importer="Ada L."*,loyalty="LOVELACE, ADA"` {
		t.Fatalf("display_name %s resolved %s", candidates(name), c.Attributes["display_name"])
	}
	for _, value := range []string{"Ada Lovelace", "ada@example.test", "ada.l@example.test", "Berlin", "Countess", "standard", `"10"`} {
		if strings.Contains(body, value) {
			t.Fatalf("hidden value %s appears in the read: %s", value, body)
		}
	}
	tier := c.Resolution["tier"]
	if string(c.Attributes["tier"]) != `"gold"` || c.ResolvedFrom["tier"] != sf || tier.Conflict || candidates(tier) != `console="gold"*` {
		t.Fatalf("tier %s conflict %v resolved %s", candidates(tier), tier.Conflict, c.Attributes["tier"])
	}
	points := c.Resolution["loyalty_points"]
	if string(c.Attributes["loyalty_points"]) != `"30"` || c.ResolvedFrom["loyalty_points"] != erp || !points.Conflict ||
		candidates(points) != `loyalty="30"*,console="20"` || !slices.Equal(points.SourcePriority, []string{"loyalty", "console"}) {
		t.Fatalf("loyalty_points %s priority %v", candidates(points), points.SourcePriority)
	}
	if string(c.Attributes["order_count"]) != `"3"` || candidates(c.Resolution["order_count"]) != `importer="3"*` {
		t.Fatalf("order_count %s", candidates(c.Resolution["order_count"]))
	}
	// Records and provenance carry exactly the visible contributions.
	for _, r := range c.Records {
		want := map[string]string{sf: "loyalty_points,tier", shop: "display_name,order_count", erp: "display_name,loyalty_points"}[r.ID]
		if r.Version != 0 {
			t.Fatalf("record %s discloses its write count", r.ID)
		}
		got := slices.Sorted(func(yield func(string) bool) {
			for path := range r.Attributes {
				if !yield(path) {
					return
				}
			}
		})
		if strings.Join(got, ",") != want {
			t.Fatalf("record %s (%s) discloses %v, want %s", r.ID, r.Source, got, want)
		}
	}
	for _, d := range c.Provenance {
		visible := map[string][]string{"display_name": {"importer", "loyalty"}, "tier": {"console"}, "order_count": {"importer"}, "loyalty_points": {"loyalty", "console"}}[d.Path]
		if !slices.Contains(visible, d.Source) {
			t.Fatalf("provenance discloses %s from %s", d.Path, d.Source)
		}
	}

	// Writes the reader may not see change nothing in the read: not values, explanations, provenance,
	// versions or times.
	s.expect(s.patch(tokenC, erp, `{"set":{"billing_city":"Hamburg"}}`, s.recordVersion(erp)), 200)
	s.expect(s.patch(tokenA, sf, `{"set":{"nickname":"Enchantress","display_name":"Augusta Ada King"}}`, s.recordVersion(sf)), 200)
	if after, _ := s.operatorRead(sf); after != body {
		t.Fatalf("hidden writes changed the read:\n%s\n%s", body, after)
	}

	// A hidden source's withdrawal is not shown; a visible one's is.
	s.expect(s.patch(tokenB, shop, `{"remove":["loyalty_points"]}`, s.recordVersion(shop)), 200)
	s.expect(s.patch(tokenA, sf, `{"remove":["loyalty_points"]}`, s.recordVersion(sf)), 200)
	_, c = s.operatorRead(sf)
	if points = c.Resolution["loyalty_points"]; candidates(points) != `loyalty="30"*,console=-` || points.Conflict {
		t.Fatalf("after withdrawals %s conflict %v", candidates(points), points.Conflict)
	}

	// Revoking the operator reader withholds order_count on the very next read.
	s.expect(s.request("POST", "/v1/operator/attributes/order_count/access", `{"readers":[],"sources":["importer"]}`, "", viewOperator, `"1"`), 201)
	if _, c = s.operatorRead(sf); pathAnywhere(c, "order_count") {
		t.Fatal("a revoked policy still disclosed order_count")
	}
	// Granting Salesforce for display_name discloses the canonical value and the permitted alternatives.
	s.expect(s.request("POST", "/v1/operator/attributes/display_name/access", `{"readers":["operator"],"sources":["console","importer"]}`, "", viewOperator, `"1"`), 201)
	_, c = s.operatorRead(sf)
	if name := c.Resolution["display_name"]; string(c.Attributes["display_name"]) != `"Augusta Ada King"` || !name.Conflict ||
		candidates(name) != `console="Augusta Ada King"*,importer="Ada L."` {
		t.Fatalf("display_name after grant %s", candidates(name))
	}

	// Disclosure never writes: source values, contributions, links and provenance are unchanged by reads.
	state := func() string {
		var v string
		if err := s.pool.QueryRow(context.Background(), `SELECT concat_ws('/',
			(SELECT count(*) FROM profile_links), (SELECT count(*) FROM attribute_contributions),
			(SELECT count(*) FROM provenance), (SELECT string_agg(id::text || ':' || version, ',' ORDER BY id) FROM profiles))`).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	before := state()
	for _, id := range []string{sf, shop, erp} {
		s.operatorRead(id)
	}
	if state() != before {
		t.Fatal("a read changed stored state")
	}
}

// Every read sees one snapshot. Each change commits a policy revision and a value together: importer
// becomes visible exactly when its value is "platinum". A read that took the policy from one state and
// the data from another would show importer's "silver" value.
func TestCustomer360DisclosureIsSnapshotConsistent(t *testing.T) {
	s := threeSources(t)
	trustKey(t, s.h, viewOperator, "customer_number", "console", "importer")
	sf := s.record(tokenA, `{"set":{"tier":"gold"},"identifiers":[{"namespace":"customer_number","value":"C-3002"}]}`)
	shop := s.record(tokenB, `{"set":{"tier":"silver"},"identifiers":[{"namespace":"customer_number","value":"C-3002"}]}`)
	s.reconcile()
	s.disclose("tier", "console")

	ctx := context.Background()
	flip := func(revision int, visible bool) {
		t.Helper()
		sources, value := []string{"console"}, `"silver"`
		if visible {
			sources, value = []string{"console", "importer"}, `"platinum"`
		}
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if _, err = tx.Exec(ctx, `INSERT INTO attribute_access_policies(path, revision, readers, sources) VALUES ('tier', $1, '{operator}', $2)`, revision, sources); err != nil {
			t.Fatal(err)
		}
		if _, err = tx.Exec(ctx, `UPDATE profiles SET attributes = jsonb_set(attributes, '{tier}', $2::jsonb) WHERE id = $1`, shop, value); err != nil {
			t.Fatal(err)
		}
		if err = tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}

	var wg sync.WaitGroup
	stop := make(chan struct{})
	errs := make(chan string, 64)
	seen := make(chan bool, 4096)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				w := s.request("GET", "/v1/operator/profiles/"+sf, "", "", viewOperator, "")
				var c profiles.Customer
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &c) != nil {
					errs <- w.Body.String()
					return
				}
				for _, r := range c.Records {
					if v, ok := r.Attributes["tier"]; ok && r.ID == shop {
						if string(v) != `"platinum"` || candidates(c.Resolution["tier"]) != `console="gold"*,importer="platinum"` {
							errs <- w.Body.String()
							return
						}
						select {
						case seen <- true:
						default:
						}
					}
				}
			}
		}()
	}
	// Flip at least 40 times, and on until a read has seen the visible state, so the skew the invariant
	// detects is exercised.
	for revision := 2; revision <= 41 || (len(seen) == 0 && revision <= 2001); revision++ {
		flip(revision, revision%2 == 0)
	}
	close(stop)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("a read mixed policy and data states: %s", e)
	}
	if len(seen) == 0 {
		t.Fatal("no read observed the visible state, so the invariant was never exercised")
	}
}
