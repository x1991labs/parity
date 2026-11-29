//! `nest`: the fall by path-parameter count.
//!
//! Two and three path parameters; parameters named unlike the members that fill them; an item
//! path in the singular beside a plural list; a list wrapped beside a second array; a
//! keyed-map collection; parents whose first three items have no children; a child list that
//! only an ancestor item's answer holds; an enum whose first value is empty.

use super::{array_of, document, get, mark, object, path_parameter, truth, Answer, Api, Request, Shuffle, Truth, BASE};
use parity_engine::transport::Side;
use serde_json::{json, Value};

pub struct Nest {
    shuffle: Shuffle,
}

impl Nest {
    pub fn new(seed: u64) -> Nest {
        Nest { shuffle: Shuffle::new(seed) }
    }
}

const ORGS: usize = 5;

fn org(side: Side, k: usize) -> String {
    format!("{}-org-{k}", mark(side))
}

/// Teams exist only under the last two organisations of the stable order.
fn teams(side: Side, k: usize) -> Vec<String> {
    if k < 4 {
        return Vec::new();
    }
    (1..=2).map(|j| format!("{}-team-{k}{j}", mark(side))).collect()
}

fn members(side: Side, team: &str) -> Vec<String> {
    let tail = team.rsplit('-').next().unwrap_or_default();
    (1..=2).map(|j| format!("{}-member-{tail}{j}", mark(side))).collect()
}

fn message(side: Side, k: usize) -> String {
    format!("{}msg{k:03}", mark(side))
}

/// The two messages that come first in the stable order have no attachment.
fn parts(side: Side, k: usize) -> Vec<String> {
    if k < 3 {
        return Vec::new();
    }
    vec![format!("{}part{k}", mark(side))]
}

fn project(side: Side, k: usize) -> Value {
    json!({ "name": format!("Project {k}"), "key": format!("{}PRJ{k}", mark(side).to_ascii_uppercase()), "number": 40 + k })
}

fn label(side: Side, k: usize) -> String {
    format!("{}-label-{k}", mark(side))
}

impl Api for Nest {
    fn name(&self) -> String {
        "nest".to_string()
    }

    fn description(&self) -> Value {
        let s = |name: &str| path_parameter(name, "string");
        document(
            "nest",
            BASE,
            vec![
                ("/status", get(vec![], object(&["status", "version"], &["status"]))),
                ("/orgs", get(vec![], array_of(&["id", "title"]))),
                ("/orgs/{orgKey}", get(vec![s("orgKey")], object(&["id", "title", "plan"], &["id"]))),
                ("/orgs/{orgKey}/teams", get(vec![s("orgKey")], object(&["teams", "archived"], &["teams"]))),
                ("/orgs/{orgKey}/teams/{teamId}", get(vec![s("orgKey"), s("teamId")], object(&["id", "name", "org"], &["id"]))),
                ("/orgs/{orgKey}/teams/{teamId}/members", get(vec![s("orgKey"), s("teamId")], array_of(&["id", "login"]))),
                (
                    "/orgs/{orgKey}/teams/{teamId}/members/{memberId}",
                    get(vec![s("orgKey"), s("teamId"), s("memberId")], object(&["id", "login", "role"], &["id"])),
                ),
                ("/orgs/{orgKey}/audit/{entryId}", get(vec![s("orgKey"), s("entryId")], object(&["id", "action"], &["id"]))),
                ("/messages", get(vec![], object(&["total", "unread", "tags", "messages"], &["messages"]))),
                ("/message/{ID}", get(vec![s("ID")], object(&["ID", "Subject", "Attachments"], &["ID"]))),
                // A map of header names: nothing is declared about its members.
                ("/message/{ID}/headers", get(vec![s("ID")], json!({ "type": "object", "additionalProperties": { "type": "array" } }))),
                (
                    "/message/{ID}/part/{PartID}",
                    json!({ "get": { "parameters": [s("ID"), s("PartID")], "responses": { "200": { "description": "ok", "content": { "text/plain": { "schema": { "type": "string" } } } } } } }),
                ),
                ("/settings", get(vec![], json!({ "type": "object", "additionalProperties": object(&["value", "label"], &[]) }))),
                ("/settings/{name}", get(vec![s("name")], object(&["value", "label"], &["value"]))),
                ("/projects", get(vec![], object(&["items"], &["items"]))),
                ("/projects/{projectKey}", get(vec![s("projectKey")], object(&["name", "key", "number"], &["key"]))),
                (
                    "/reports/{kind}",
                    get(
                        vec![json!({ "name": "kind", "in": "path", "required": true, "schema": { "type": "string", "enum": ["", "daily", "weekly"] } })],
                        object(&["kind", "rows"], &["kind"]),
                    ),
                ),
                ("/archive", get(vec![], array_of(&["id", "title"]))),
                ("/archive/{archiveId}", get(vec![s("archiveId")], object(&["id", "title"], &["id"]))),
                ("/labels", get(vec![], array_of(&["id", "text"]))),
                ("/label-usage/{labelId}", get(vec![s("labelId")], object(&["count"], &["count"]))),
            ],
        )
    }

    fn answer(&self, request: &Request) -> Answer {
        let side = request.side;
        if request.method != "GET" {
            return Answer::json(405, json!({ "error": "method not allowed" }));
        }
        let org_number = |id: &str| (1..=ORGS).find(|k| org(side, *k) == id);
        let message_number = |id: &str| (1..=4).find(|k| message(side, *k) == id);
        match request.path()[..] {
            ["status"] => Answer::json(200, json!({ "status": "ok", "version": "1.0" })),
            ["orgs"] => {
                let all = (1..=ORGS).map(|k| json!({ "id": org(side, k), "title": format!("Org {k}") })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["orgs", id] => match org_number(id) {
                Some(k) => Answer::json(200, json!({ "id": org(side, k), "title": format!("Org {k}"), "plan": "free" })),
                None => Answer::not_found(),
            },
            ["orgs", id, "teams"] => match org_number(id) {
                Some(k) => {
                    let all = teams(side, k).into_iter().map(|t| json!({ "id": t.clone(), "name": format!("Team {t}") })).collect();
                    Answer::json(200, json!({ "teams": self.shuffle.apply(side, all), "archived": [] }))
                }
                None => Answer::not_found(),
            },
            ["orgs", id, "teams", team] => match org_number(id).filter(|k| teams(side, *k).iter().any(|t| t == team)) {
                Some(k) => Answer::json(200, json!({ "id": team, "name": format!("Team {team}"), "org": org(side, k) })),
                None => Answer::not_found(),
            },
            ["orgs", id, "teams", team, "members"] => match org_number(id).filter(|k| teams(side, *k).iter().any(|t| t == team)) {
                Some(_) => {
                    let all = members(side, team).into_iter().map(|m| json!({ "id": m.clone(), "login": format!("user-{m}") })).collect();
                    Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
                }
                None => Answer::not_found(),
            },
            ["orgs", id, "teams", team, "members", member] => {
                let known = org_number(id).is_some_and(|k| teams(side, k).iter().any(|t| t == team)) && members(side, team).iter().any(|m| m == member);
                if known {
                    Answer::json(200, json!({ "id": member, "login": format!("user-{member}"), "role": "member" }))
                } else {
                    Answer::not_found()
                }
            }
            // Audit entries exist, and nothing lists them.
            ["orgs", id, "audit", entry] => match org_number(id).filter(|k| entry == format!("{}-audit-{k}", mark(side))) {
                Some(_) => Answer::json(200, json!({ "id": entry, "action": "created" })),
                None => Answer::not_found(),
            },
            ["messages"] => {
                let all = (1..=4).map(|k| json!({ "ID": message(side, k), "Subject": format!("Subject {k}") })).collect();
                Answer::json(200, json!({ "total": 4, "unread": 4, "tags": ["inbox", "work"], "messages": self.shuffle.apply(side, all) }))
            }
            ["message", id] => match message_number(id) {
                Some(k) => {
                    let attachments: Vec<Value> = parts(side, k).into_iter().map(|p| json!({ "PartID": p, "FileName": "a.txt" })).collect();
                    Answer::json(200, json!({ "ID": message(side, k), "Subject": format!("Subject {k}"), "Attachments": attachments }))
                }
                None => Answer::not_found(),
            },
            ["message", id, "headers"] => match message_number(id) {
                Some(k) => Answer::json(200, json!({ "Subject": [format!("Subject {k}")], "From": ["a@example.test"] })),
                None => Answer::not_found(),
            },
            ["message", id, "part", part] => match message_number(id).filter(|k| parts(side, *k).iter().any(|p| p == part)) {
                Some(_) => Answer::text(200, "text/plain", "the attachment"),
                None => Answer::not_found(),
            },
            ["settings"] => Answer::json(200, json!({ "alpha": { "value": 1, "label": "Alpha" }, "beta": { "value": 2, "label": "Beta" } })),
            ["settings", "alpha"] => Answer::json(200, json!({ "value": 1, "label": "Alpha" })),
            ["settings", "beta"] => Answer::json(200, json!({ "value": 2, "label": "Beta" })),
            ["projects"] => {
                let all = (1..=3).map(|k| project(side, k)).collect();
                Answer::json(200, json!({ "items": self.shuffle.apply(side, all) }))
            }
            ["projects", key] => match (1..=3).map(|k| project(side, k)).find(|p| p["key"] == json!(key)) {
                Some(found) => Answer::json(200, found),
                None => Answer::not_found(),
            },
            ["reports", "daily"] | ["reports", "weekly"] => Answer::json(200, json!({ "kind": request.segments[1], "rows": 3 })),
            ["archive"] => Answer::json(200, json!([])),
            ["labels"] => {
                let all = (1..=3).map(|k| json!({ "id": label(side, k), "text": format!("Label {k}") })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["label-usage", id] if (1..=3).any(|k| label(side, k) == id) => Answer::json(200, json!({ "count": 2 })),
            _ => Answer::not_found(),
        }
    }

    fn truth(&self) -> Vec<Truth> {
        vec![
            truth("GET /status", true, "", &[]),
            truth("GET /orgs", true, "", &[]),
            truth("GET /orgs/{orgKey}", true, "the parameter is named unlike the member", &[("orgKey", &["GET /orgs#id"])]),
            truth("GET /orgs/{orgKey}/teams", true, "", &[("orgKey", &["GET /orgs#id"])]),
            truth(
                "GET /orgs/{orgKey}/teams/{teamId}",
                true,
                "the first three organisations have no team",
                &[("orgKey", &["GET /orgs#id"]), ("teamId", &["GET /orgs/{orgKey}/teams#id"])],
            ),
            truth(
                "GET /orgs/{orgKey}/teams/{teamId}/members",
                true,
                "",
                &[("orgKey", &["GET /orgs#id"]), ("teamId", &["GET /orgs/{orgKey}/teams#id"])],
            ),
            truth(
                "GET /orgs/{orgKey}/teams/{teamId}/members/{memberId}",
                true,
                "three parameters",
                &[
                    ("orgKey", &["GET /orgs#id"]),
                    ("teamId", &["GET /orgs/{orgKey}/teams#id"]),
                    ("memberId", &["GET /orgs/{orgKey}/teams/{teamId}/members#id"]),
                ],
            ),
            truth("GET /orgs/{orgKey}/audit/{entryId}", false, "nothing lists audit entries", &[("orgKey", &["GET /orgs#id"])]),
            truth("GET /messages", true, "a list wrapped beside a second array", &[]),
            truth("GET /message/{ID}", true, "a singular item path beside a plural list", &[("ID", &["GET /messages#ID"])]),
            truth("GET /message/{ID}/headers", true, "", &[("ID", &["GET /messages#ID"])]),
            truth(
                "GET /message/{ID}/part/{PartID}",
                true,
                "the part is listed only in the message's own answer, and the first two messages have none",
                &[("ID", &["GET /messages#ID"]), ("PartID", &["GET /message/{ID}#PartID"])],
            ),
            truth("GET /settings", true, "a keyed map", &[]),
            truth("GET /settings/{name}", true, "an item of a keyed map", &[("name", &["GET /settings#$key"])]),
            truth("GET /projects", true, "", &[]),
            truth("GET /projects/{projectKey}", true, "addressed by a member that is not the identifier", &[("projectKey", &["GET /projects#key"])]),
            truth("GET /reports/{kind}", true, "an enum whose first value is empty", &[("kind", &["declared"])]),
            truth("GET /archive", false, "empty in both installations", &[]),
            truth("GET /archive/{archiveId}", false, "its list is empty", &[]),
            truth("GET /labels", true, "", &[]),
            truth("GET /label-usage/{labelId}", true, "the answer does not carry the identifier", &[("labelId", &["GET /labels#id"])]),
        ]
    }
}
