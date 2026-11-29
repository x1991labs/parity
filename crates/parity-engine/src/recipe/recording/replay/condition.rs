//! Challenge each conditional input separately. Re-read state after a rejection.
use super::*;
impl<T: Transport> Run<'_, T> {
    pub(super) async fn challenge_condition(
        &self,
        i: usize,
        req: &PreparedRequest,
        history: &[Reply],
        e: &mut Evidence,
    ) -> Result<(), Stop> {
        let op = &self.plan.steps[i];
        if let Some(prior) = op
            .if_match
            .or_else(|| op.conditional_fields.first().and_then(|p| op.bindings.get(p)).map(|s| s.step))
        {
            // Invalidate exactly one observed condition at a time. The item
            // must retain the previously witnessed state after rejection.
            for field in op.conditional_fields.iter().map(Some).chain(op.if_match.map(|_| None)) {
                let mut invalid = req.clone();
                if let Some(p) = field {
                    let mut body: Value = serde_json::from_slice(invalid.body.as_deref().unwrap_or_default())
                        .map_err(|_| stop(Outcome::Inconclusive, i, "Conditional body unavailable."))?;
                    let target = body
                        .pointer_mut(p)
                        .ok_or_else(|| stop(Outcome::Inconclusive, i, "Missing conditional field."))?;
                    *target = if let Some(s) = target.as_str() {
                        Value::String(neighbor(s))
                    } else if let Some(n) = target.as_u64() {
                        Value::from(n.checked_add(1).unwrap_or_else(|| n - 1))
                    } else if let Some(n) = target.as_i64() {
                        Value::from(n.saturating_add(1))
                    } else {
                        return Err(stop(Outcome::Inconclusive, i, "Unsupported condition type."));
                    };
                    invalid.body = Some(serde_json::to_vec(&body).unwrap());
                } else if let Some(v) = invalid.headers.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case("if-match")) {
                    v.1 = format!("\"parity-{}\"", &digest(v.1.as_bytes())[..20]);
                }
                let rejection = self.send(&invalid, i).await?;
                if !matches!(rejection.status, 409 | 412) {
                    if (200..300).contains(&rejection.status) {
                        e.differences.push(Difference {
                            baseline_value: None,
                            candidate_value: None,
                            step: i + 1,
                            field: field.cloned().unwrap_or_else(|| "If-Match".into()),
                            reason: "An invalid condition returned a success status where the baseline requires a conflict.",
                        });
                    }
                    return Err(stop(
                        if (200..300).contains(&rejection.status) {
                            Outcome::Changed
                        } else {
                            Outcome::Inconclusive
                        },
                        i,
                        "Invalid-condition challenge did not receive the required conflict response. Further writes withheld.",
                    ));
                }
                let read = self.request(&self.plan.steps[prior], history, i, None)?;
                let after = self.send(&read, i).await?;
                if !self.retained(prior, history, &after) {
                    return Err(stop(
                        Outcome::Inconclusive,
                        i,
                        "The rejected request did not preserve the observed subject and state.",
                    ));
                }
            }
        }
        Ok(())
    }
    pub(super) async fn challenge_stale(
        &self,
        i: usize,
        history: &[Reply],
        e: &mut Evidence,
        conditional: &mut Vec<(usize, PreparedRequest)>,
    ) -> Result<(), Stop> {
        let op = &self.plan.steps[i];
        let mut pending = Vec::new();
        for (at, request) in std::mem::take(conditional) {
            let protected = &self.plan.steps[at];
            if op.path != protected.path {
                pending.push((at, request));
                continue;
            }
            let retry = self.send(&request, at).await?;
            if !matches!(retry.status, 409 | 412) {
                if (200..300).contains(&retry.status) {
                    e.differences.push(Difference {
                        baseline_value: None,
                        candidate_value: None,
                        step: at + 1,
                        field: protected.conditional_fields.first().cloned().unwrap_or_else(|| "If-Match".into()),
                        reason: "A stale condition returned a success status where the baseline requires a conflict.",
                    });
                }
                return Err(stop(
                    if (200..300).contains(&retry.status) {
                        Outcome::Changed
                    } else {
                        Outcome::Inconclusive
                    },
                    at,
                    "The service did not reject the stale conditional request.",
                ));
            }
            let checked = self.send(&self.request(op, history, i, None)?, i).await?;
            if !self.retained(i, history, &checked) {
                return Err(stop(
                    Outcome::Inconclusive,
                    i,
                    "The subject or its observed state changed after stale replay.",
                ));
            }
            e.rejected_stale_requests.push(at + 1);
        }
        *conditional = pending;
        Ok(())
    }
    fn retained(&self, i: usize, history: &[Reply], after: &Reply) -> bool {
        let original = &history[i];
        let op = &self.plan.steps[i];
        after.status == original.status
            && after.etag == original.etag
            && op.witness.as_ref().is_some_and(|w| {
                w.identity
                    .keys()
                    .chain(w.fields.keys())
                    .all(|p| after.body.pointer(p) == original.body.pointer(p))
            })
            && self
                .plan
                .steps
                .iter()
                .flat_map(|op| op.conditional_fields.iter().filter_map(|p| op.bindings.get(p)))
                .filter(|s| s.step == i)
                .all(|s| after.body.pointer(&s.pointer) == original.body.pointer(&s.pointer))
    }
}
