# ADR 0018 Unified customer profiles: identity graph and attribute resolution

Accepted 2026-11-12 for the synthetic development environment. It supersedes the first-writer ownership rule of [ADR 0001](0001-architecture.md) for values across sources.

## Context

Customer Fabric unifies customer data from independent source systems: CRM, commerce, loyalty and more. Several records describe one customer, and their values overlap and disagree. Records arrive before anyone has configured how to recognise them. Associations can be wrong and must be correctable without losing source data.

## Decision

### Source profiles are durable records

- **What a source profile is.** Every profile created by a source is that source's record: its namespaced identifiers and its own attribute values, with provenance and per-attribute tombstones. Only the source that created it writes it, so values from different sources never overwrite each other.
- **Writes are atomic.** A write is applied whole or rejected whole. It is rejected only for validation (422), an identifier or idempotency conflict (409), a stale version (412) or the lifecycle fence.
- **Writing the unified ID.** A source that writes a unified customer's ID writes its own record in that customer:
  - one source record there: the write goes to it;
  - none: 403, the same answer as for an unknown profile;
  - several: 409 (write the record's own ID instead).
- If-Match always refers to the record written.

A customer's profile anchor ([ADR 0005](0005-customer-profile-linking.md)) is not a source profile. It is never linked and never written by a source.

### The identity graph

**Links.** An identity link connects two source profiles that a trusted identity key says are the same customer.

- A governance admin declares a trusted identity key: an identifier namespace, such as a master customer number, and the 2 to 20 sources trusted to present it.
- Two active, unrestricted source profiles are linked when sources trusted for the key hold the same value in that namespace.
- Each link is stored with its key namespace and its history.

**Unified customers.** The connected profiles form one unified customer.

- Its **canonical ID** is the oldest member's ID; ties go to the lower ID.
- Every other member ID resolves to it as an **alias**. Reads accept any member ID and answer with the canonical ID, so no earlier ID dangles.
- Unification is logical. No profile, identifier, value, provenance, consent record or audit entry is moved, merged or deleted.

**Conflicts are never linked.**

- A link that would give one customer two different values of one trusted key is refused and recorded as a `conflict`. That covers ambiguous and contradictory identities, including a record that itself holds two values of one key.
- Where competing links contradict each other, the profile reconciled first decides which one stands. When links are removed, the customers concerned and the profiles once refused for conflicting with them are reconciled again, so a link held back only by a removed one is made.
- Inactive or restricted profiles are never linked. A profile that becomes so loses its links.
- The deployment's database is one tenant, so a link never crosses tenants.

**Correction.**

- An identity reviewer removes a wrong link, citing the review or ticket it rests on. The customers are recalculated at once, and the pair is not linked by that key again; another trusted key can still link it.
- Removing or changing a key removes the links it no longer supports.

### Reconciliation

Resolution is continuous and covers existing data. A profile is queued for reconciliation in the same transaction when any of these happens:

- a write adds identifiers, a new record's included;
- a key is declared, changed or removed: every profile with identifiers in that namespace is queued;
- its restriction changes.

**The reconciler.** The reconciler in the API process recomputes each queued profile's links from current state. It is idempotent: repeating a step changes nothing. It then recalculates every affected customer.

- **Serialization.** Steps take one graph lock, so they are serialized with each other and with corrections. Profile writes never wait for them.
- **Audit.** Every decision is recorded append-only: link, unlink, conflict, canonical change.
- **Downstream event.** A profile whose canonical ID changes emits `profile.unified.v1` through the outbox, naming its canonical ID and carrying the profile's current version; the relay publishes it after that version's change. Webhook subscriptions carry record changes only.

Configuring keys after the first import is therefore normal: the reconciler resolves what is already there.

### Attribute resolution

A unified customer's attributes are resolved per attribute from its members' values. The members' own values are kept and shown with their sources.

- **Policies.** Each attribute may have a resolution policy:
  - `source_priority`: the first listed source with a value wins; unlisted sources rank after all listed ones;
  - `most_recent`: the most recently updated value wins.
- **Without a policy,** and between equally ranked values, the earliest value still held wins, then the lower record ID. That is the value whose source set it first and has not withdrawn it since. A routine overlap therefore keeps the existing unified value and records the alternative, with no manual step.
- **Determinism.** Resolution depends only on the members' current values, their timestamps and the policies. It is recalculated on every read and always gives the same answer for the same state. Unification and correction never rewrite source values.

## Consequences

- **What changes for sources:**
  - several sources contribute to one customer without approvals, and overlapping fields never block a record or discard others;
  - first-writer ownership across sources is gone;
  - a removal withdraws only that source's value.
- **Readers:**
  - The operator profile API lists unified customers by canonical ID and shows each one: aliases, members with their own values and versions, resolved attributes with the record each comes from, identifiers and provenance. Its identity history lists links and decisions.
  - **Operator reads are governed by the attribute access policies** (decided 2026-11-29). Identity resolution decides which records belong together, attribute resolution the canonical ranking, and authorization what each reader sees; the three stay separate. The `profile_reader` role permits the call, never the data, and disclosure denies by default: a contribution is visible only if its attribute is defined and its current access policy names both the `operator` reader and the record's source.
    - **The read is reader-scoped and labelled** (`reader: operator`). Each attribute is resolved over the visible contributions, in the canonical ranking. When the canonical value comes from a source the reader may not see, the reader sees the best visible value instead; it is never presented as the canonical winner, and the canonical ranking itself is unchanged for every other use.
    - **Nothing hidden affects the read.** The read is a function of the visible contributions alone, so a hidden contribution cannot be inferred from values, candidate counts, conflict flags, source priorities, provenance or times: explanations list and compare only visible contributions and name only visible sources; provenance holds the 100 latest decisions on visible attributes of records whose source is visible; a record's `updated_at` is its latest visible change or its creation, its version (which counts every write) is omitted, and the customer's `updated_at` follows its records. A test asserts that a hidden source's writes leave the read byte-for-byte unchanged.
    - **One snapshot.** Definitions, policies and data are read in one repeatable-read transaction per request, so a policy change or withdrawal applies to the next read; nothing is cached. Disclosure never changes contributions, links or provenance.
    - **Identity data stays visible.** Canonical and alias IDs, record creation times, sources and source identifiers are identity data, not attribute data. Identifier namespaces are not governed by attribute access policies, so a source should not present a protected attribute value as an identifier.
    - **The governed customer view agrees.** It shares the disclosure rule and lists the same visible values without choosing one.
    - **No bypass.** Unrestricted access for troubleshooting would be a separate, explicitly authorized and audited capability; none exists.
    - **Match candidates satisfy both readers.** Candidates and their agreeing and disagreeing signals are shown to operators, so a value takes part only if its policy grants both the `matching` and the `operator` reader (decided 2026-11-29, #178). A matching grant alone therefore has no effect. The review trail keeps the class and signals shown at decision time but discloses them under the current policies on every read: a signal no longer visible for both records' sources is dropped, and the class is then withheld.
    - **Still open (#178):** segment previews report predicate outcomes under the `segmentation` reader, and operational event and delivery logs show record versions.
  - Each attribute's resolution is explained, as the same computation, on the same snapshot: the rule applied (the policy, or `earliest_held`), whether members' live values conflict, and every visible contribution ranked as the rule ranks it, with its source, record, value, and contribution and update times. Withdrawals are listed and never selected. Only operator reads carry the explanation, because it names the resolution policies. Added 2026-11-29 for [#76](https://github.com/buelbuel/customer-fabric/issues/76).
  - The governed customer view, matching, consent, segments and activation keep reading source records, unchanged.
- **Not done here:**
  - automatic linking by probabilistic match classes (match reviews stay advisory);
  - resolution policies by verification status;
  - unified views for segmentation.
