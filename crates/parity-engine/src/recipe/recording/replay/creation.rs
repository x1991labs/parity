//! Same-side evidence of vacancy and complete inventory changes.
use super::*;
pub(super) type Keys = std::collections::BTreeSet<String>;

pub(super) enum BeforeCreation {
    Vacant(Vec<String>),
    Complete(Keys),
}

fn projected_keys(body: &Value, view: &ItemView) -> Option<Keys> {
    let rows = body.pointer(&view.items_pointer)?.as_array()?;
    if rows.len() > 10000 {
        return None;
    }
    let filtered: Vec<_> = rows
        .iter()
        .filter(|r| view.predicates.iter().all(|(p, v)| r.pointer(p) == Some(v)))
        .collect();
    let keys: Keys = filtered
        .iter()
        .map(|r| r.pointer(&view.identity_pointer).and_then(as_segment))
        .collect::<Option<_>>()?;
    (keys.len() == filtered.len()).then_some(keys)
}

impl<T: Transport> Run<'_, T> {
    pub(super) async fn view_keys(&self, req: &PreparedRequest, view: &ItemView, i: usize) -> Result<Keys, Stop> {
        let mut req = req.clone();
        req.method = "GET".into();
        req.body = None;
        if let Some(inv) = &view.request {
            let mut url = Url::parse(&req.url).map_err(|_| stop(Outcome::Inconclusive, i, "Invalid inventory address."))?;
            url.set_path(&inv.path);
            url.set_query(None);
            if !inv.query.is_empty() {
                url.query_pairs_mut().extend_pairs(&inv.query);
            }
            req.url = url.into();
            req.method = inv.method.clone();
            req.body = inv.body.as_ref().map(|v| serde_json::to_vec(v).unwrap());
            if req.body.is_some() {
                set_header(&mut req.headers, "content-type", "application/json".into());
            }
        }
        let reply = self.send(&req, i).await?;
        let complete = view.completion.iter().all(|c| match &c.expect {
            CompletionValue::Equals(v) => reply.body.pointer(&c.pointer) == Some(v),
            CompletionValue::LengthBelow(n) => reply
                .body
                .pointer(&c.pointer)
                .and_then(Value::as_array)
                .is_some_and(|rows| rows.len() < *n),
            CompletionValue::Absent(yes) => *yes && reply.body.pointer(&c.pointer).is_none(),
        });
        if !complete {
            return Err(stop(
                Outcome::Inconclusive,
                i,
                "The declared inventory did not demonstrate a complete page. No membership assertion was made.",
            ));
        }
        (reply.status == 200)
            .then(|| projected_keys(&reply.body, view))
            .flatten()
            .ok_or_else(|| {
                stop(
                    Outcome::Inconclusive,
                    i,
                    "The declared complete collection did not supply distinct, usable item identities.",
                )
            })
    }

    // Compare only the scoped projection. Per-read clocks and other business
    // values are not evidence that the environments share a store.
    pub(super) async fn visible_start(&self) -> Result<Vec<Keys>, Stop> {
        let mut signals = vec![];
        for g in self
            .plan
            .guards
            .iter()
            .filter(|g| self.plan.steps[g.write].path.iter().all(|p| matches!(p, Segment::Text(_))))
        {
            let op = &self.plan.steps[g.write];
            let mut read = op.clone();
            read.method = "GET".into();
            read.body = None;
            read.bindings.clear();
            let req = self.request(&read, &[], g.write, None)?;
            if let Some(view) = &g.complete_view {
                signals.push(self.view_keys(&req, view, g.write).await?);
            } else if !g.fixed {
                let r = self.send(&req, g.write).await?;
                if let Some(rows) = r.body.as_array() {
                    signals.push(
                        rows.iter()
                            .filter_map(|row| row.pointer(&g.key_pointer).and_then(as_segment))
                            .collect(),
                    );
                }
            }
        }
        Ok(signals)
    }

    /// A collection can suggest prospective addresses. Only an item-level
    /// absence response at the address actually acknowledged can prove newness.
    pub(super) async fn prepare_creation(
        &self,
        guard: &CreateGuard,
        history: &[Reply],
        req: &mut PreparedRequest,
    ) -> Result<BeforeCreation, Stop> {
        let i = guard.write;
        if let Some(view) = &guard.complete_view {
            return self.view_keys(req, view, i).await.map(BeforeCreation::Complete);
        }
        let item = &self.plan.steps[guard.item_read];
        let mut possibilities = vec![guard.recorded_key.clone()];
        if !guard.fixed {
            let mut list = req.clone();
            list.method = "GET".into();
            list.body = None;
            let inventory = self.send(&list, i).await?;
            if let Some(rows) = inventory.body.as_array() {
                let mut keys: Vec<u64> = rows
                    .iter()
                    .filter_map(|r| r.pointer(&guard.key_pointer).and_then(as_segment)?.parse().ok())
                    .collect();
                keys.sort_unstable();
                keys.dedup();
                if let Some(&max) = keys.last() {
                    for increment in [1, keys.iter().rev().nth(1).map_or(1, |n| max - n)] {
                        if let Some(next) = max.checked_add(increment) {
                            possibilities.push(next.to_string());
                        }
                    }
                }
            }
            let own = reservation(guard, self.side);
            let peer = reservation(
                guard,
                match self.side {
                    Side::Baseline => Side::Candidate,
                    Side::Candidate => Side::Baseline,
                },
            );
            let probe = self.request(item, history, i, Some((&guard.locator, &peer)))?;
            let other = self.send(&probe, i).await?;
            if !(matches!(other.status, 404 | 410) || (other.status == 200 && !self.has_fixture_values(guard, &other.body))) {
                return Err(stop(
                    Outcome::PreconditionFailed,
                    i,
                    "The peer fixture address is occupied or its state cannot be checked. Restore independent copies.",
                ));
            }
            let reserved = self.request(item, history, i, Some((&guard.locator, &own)))?;
            if !matches!(self.send(&reserved, i).await?.status, 404 | 410) {
                return Err(stop(
                    Outcome::PreconditionFailed,
                    i,
                    "The selected fixture address is occupied or unobservable.",
                ));
            }
            // Select the fixture address through the same JSON resource field.
            // Services that ignore the hint must still return a proven vacant key.
            let collection_post = self.plan.steps[i].method == "POST"
                && item.path.len() == self.plan.steps[i].path.len() + 1
                && item.path.starts_with(&self.plan.steps[i].path);
            if let Some(field) = guard.key_pointer.strip_prefix('/').filter(|p| collection_post && !p.contains('/')) {
                if let Some(mut object) = req.body.as_deref().and_then(|b| serde_json::from_slice::<Value>(b).ok()) {
                    if let Some(map) = object.as_object_mut() {
                        let field = field.replace("~1", "/").replace("~0", "~");
                        if !map.contains_key(&field) {
                            let value = if guard.numeric_value {
                                serde_json::from_str(&own)
                                    .map_err(|_| stop(Outcome::Inconclusive, i, "Unsupported numeric resource key."))?
                            } else {
                                Value::String(own.clone())
                            };
                            map.insert(field, value);
                            req.body = Some(serde_json::to_vec(&object).unwrap());
                        }
                    }
                }
            }
            possibilities.push(own);
        }
        possibilities.sort();
        possibilities.dedup();
        let mut vacant = Vec::new();
        for key in possibilities {
            let probe = self.request(item, history, i, Some((&guard.locator, &key)))?;
            if matches!(self.send(&probe, i).await?.status, 404 | 410) {
                vacant.push(key);
            }
        }
        if vacant.is_empty() {
            return Err(stop(
                Outcome::PreconditionFailed,
                i,
                "No prospective item address was independently observed absent before creation.",
            ));
        }
        Ok(BeforeCreation::Vacant(vacant))
    }

    fn has_fixture_values(&self, guard: &CreateGuard, body: &Value) -> bool {
        self.plan.steps[guard.item_read].witness.as_ref().is_some_and(|w| {
            w.fields
                .iter()
                .any(|(p, v)| matches!(v,Expected::Literal(h) if body.pointer(p).is_some_and(|v| value_hash(v)==*h)))
        })
    }
}
fn reservation(g: &CreateGuard, side: Side) -> String {
    let seed = digest(format!("{}:{}:{}", side.as_str(), g.write, g.recorded_key).as_bytes());
    let n = u32::from_str_radix(&seed[..8], 16).unwrap();
    if g.recorded_key.bytes().all(|c| c.is_ascii_digit()) {
        return (20000 + n % 24000).to_string();
    }
    let mut idx = 0;
    g.recorded_key
        .bytes()
        .map(|c| {
            let v = seed.as_bytes()[idx % 64];
            idx += 1;
            match c {
                b'0'..=b'9' | b'a'..=b'f' => v as char,
                b'A'..=b'F' => (v as char).to_ascii_uppercase(),
                b'g'..=b'z' => (b'a' + v % 26) as char,
                b'G'..=b'Z' => (b'A' + v % 26) as char,
                _ => c as char,
            }
        })
        .collect()
}
