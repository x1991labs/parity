//! `perenv`: two installations of the same code that hold the same things under their own
//! identifiers.
//!
//! Identifiers generated per installation; integer sequences with different offsets; the same
//! integers naming different resources; lists ordered differently per side and per request; a
//! natural key; decoy collections with colliding small integers; a sub-read that exists only
//! for items in one state; an operation that answers anything alike.

use super::{array_of, document, get, mark, object, path_parameter, truth, Answer, Api, Request, Shuffle, Truth, BASE};
use parity_engine::transport::Side;
use serde_json::{json, Value};

pub struct PerEnv {
    shuffle: Shuffle,
}

impl PerEnv {
    pub fn new(seed: u64) -> PerEnv {
        PerEnv { shuffle: Shuffle::new(seed) }
    }
}

/// Generated per installation: nothing about one side's identifiers says anything of the other's.
fn device(side: Side, k: u64) -> String {
    let salt: u64 = if side == Side::Baseline { 0x9e37_79b9 } else { 0x85eb_ca6b };
    let mixed = (k + 1).wrapping_mul(salt).wrapping_mul(0x2545_f491_4f6c_dd1d) >> 20;
    format!("{}{:010x}", mark(side), mixed & 0xff_ffff_ffff)
}

fn devices(side: Side) -> Vec<String> {
    (0..6).map(|k| device(side, k)).collect()
}

/// A device has a display or not. Which ones do is the same data on both sides, and it falls on
/// different identifiers: the first device of the stable order has one on the baseline only.
fn has_display(side: Side, uid: &str) -> bool {
    let mut sorted = devices(side);
    sorted.sort();
    let position = sorted.iter().position(|d| d == uid).unwrap_or(0);
    match side {
        Side::Baseline => position % 2 == 0,
        Side::Candidate => position % 2 == 1,
    }
}

fn offset(side: Side, baseline: i64, candidate: i64) -> i64 {
    if side == Side::Baseline {
        baseline
    } else {
        candidate
    }
}

fn readings(side: Side, uid: &str) -> Vec<i64> {
    let position = devices(side).iter().position(|d| d == uid).unwrap_or(0) as i64;
    (0..2).map(|j| offset(side, 300, 9300) + position * 10 + j).collect()
}

fn invoices(side: Side) -> Vec<i64> {
    (1..=5).map(|k| offset(side, 100, 5000) + k).collect()
}

fn users(side: Side) -> Vec<Value> {
    (1..=4)
        .map(|k| json!({ "id": offset(side, 10, 70) + k, "email": format!("person{k}@example.test"), "name": format!("Person {k}") }))
        .collect()
}

fn ticket(side: Side, id: i64) -> Value {
    json!({ "id": id, "title": format!("{} ticket {id}", if side == Side::Baseline { "north" } else { "south" }), "state": "open" })
}

/// Gadgets are addressed by `ref`. `seq` holds the same numbers in another order.
fn gadgets() -> Vec<Value> {
    (0..5).map(|i| json!({ "seq": 5 + i, "ref": 9 - i, "label": format!("G{i}") })).collect()
}

impl Api for PerEnv {
    fn name(&self) -> String {
        "perenv".to_string()
    }

    fn description(&self) -> Value {
        let s = |name: &str| path_parameter(name, "string");
        let n = |name: &str| path_parameter(name, "integer");
        document(
            "perenv",
            BASE,
            vec![
                ("/devices", get(vec![], array_of(&["uid", "label"]))),
                ("/devices/{uid}", get(vec![s("uid")], object(&["uid", "label", "display"], &["uid"]))),
                ("/devices/{uid}/readings", get(vec![s("uid")], object(&["readings"], &["readings"]))),
                ("/devices/{uid}/readings/{readingId}", get(vec![s("uid"), n("readingId")], object(&["id", "value", "device"], &["id"]))),
                ("/devices/{uid}/render", get(vec![s("uid")], object(&["width", "height"], &["width"]))),
                ("/invoices", get(vec![], array_of(&["id", "total"]))),
                ("/invoices/{invoiceId}", get(vec![n("invoiceId")], object(&["id", "total"], &["id"]))),
                ("/tickets", get(vec![], object(&["data"], &["data"]))),
                ("/tickets/{id}", get(vec![n("id")], object(&["id", "title", "state"], &["id"]))),
                ("/ticket-summary/{ticketId}", get(vec![n("ticketId")], object(&["open", "closed"], &["open"]))),
                ("/users", get(vec![], array_of(&["id", "email", "name"]))),
                ("/users/{id}", get(vec![n("id")], object(&["id", "email", "name"], &["id"]))),
                ("/archive/crates", get(vec![], array_of(&["crateId", "contents"]))),
                ("/depot/crates", get(vec![], array_of(&["crateId", "contents"]))),
                ("/crates/{crateId}", get(vec![n("crateId")], object(&["crateId", "contents"], &["crateId"]))),
                ("/gadgets", get(vec![], object(&["items"], &["items"]))),
                ("/gadgets/{gadgetId}", get(vec![n("gadgetId")], object(&["seq", "ref", "label"], &["ref"]))),
                ("/lifecycle/{deviceUid}", get(vec![s("deviceUid")], object(&["stage"], &["stage"]))),
            ],
        )
    }

    fn answer(&self, request: &Request) -> Answer {
        let side = request.side;
        if request.method != "GET" {
            return Answer::json(405, json!({ "error": "method not allowed" }));
        }
        let number = |text: &str| text.parse::<i64>().ok();
        match request.path()[..] {
            ["devices"] => {
                let all = devices(side).into_iter().enumerate().map(|(k, uid)| json!({ "uid": uid, "label": format!("Device {k}") })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["devices", uid] => match devices(side).iter().position(|d| d == uid) {
                Some(k) => Answer::json(200, json!({ "uid": uid, "label": format!("Device {k}"), "display": has_display(side, uid) })),
                None => Answer::not_found(),
            },
            ["devices", uid, "readings"] if devices(side).iter().any(|d| d == uid) => {
                let all = readings(side, uid).into_iter().map(|id| json!({ "id": id, "value": id % 7 })).collect();
                Answer::json(200, json!({ "readings": self.shuffle.apply(side, all) }))
            }
            ["devices", uid, "readings", reading] if devices(side).iter().any(|d| d == uid) => match number(reading).filter(|id| readings(side, uid).contains(id)) {
                Some(id) => Answer::json(200, json!({ "id": id, "value": id % 7, "device": uid })),
                None => Answer::not_found(),
            },
            // Exists only for a device with a display.
            ["devices", uid, "render"] if devices(side).iter().any(|d| d == uid) && has_display(side, uid) => Answer::json(200, json!({ "width": 320, "height": 240 })),
            ["invoices"] => {
                let all = invoices(side).into_iter().map(|id| json!({ "id": id, "total": id * 3 })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["invoices", id] => match number(id).filter(|id| invoices(side).contains(id)) {
                Some(id) => Answer::json(200, json!({ "id": id, "total": id * 3 })),
                None => Answer::not_found(),
            },
            ["tickets"] => {
                let all = (1..=6).map(|id| ticket(side, id)).collect();
                Answer::json(200, json!({ "data": self.shuffle.apply(side, all) }))
            }
            ["tickets", id] => match number(id).filter(|id| (1..=6).contains(id)) {
                Some(id) => Answer::json(200, ticket(side, id)),
                None => Answer::not_found(),
            },
            ["ticket-summary", id] if number(id).is_some_and(|id| (1..=6).contains(&id)) => Answer::json(200, json!({ "open": 1, "closed": 0 })),
            ["users"] => Answer::json(200, Value::Array(self.shuffle.apply(side, users(side)))),
            ["users", id] => match users(side).into_iter().find(|u| Some(u["id"].as_i64().unwrap_or(0)) == number(id)) {
                Some(found) => Answer::json(200, found),
                None => Answer::not_found(),
            },
            // The decoy: the same small integers, naming archived crates.
            ["archive", "crates"] => {
                let all = (1..=5).map(|id| json!({ "crateId": id, "contents": format!("archived-{id}") })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["depot", "crates"] => {
                let all = (1..=5).map(|id| json!({ "crateId": id, "contents": format!("live-{id}") })).collect();
                Answer::json(200, Value::Array(self.shuffle.apply(side, all)))
            }
            ["crates", id] => match number(id).filter(|id| (1..=5).contains(id)) {
                Some(id) => Answer::json(200, json!({ "crateId": id, "contents": format!("live-{id}") })),
                None => Answer::not_found(),
            },
            ["gadgets"] => Answer::json(200, json!({ "items": self.shuffle.apply(side, gadgets()) })),
            ["gadgets", id] => match gadgets().into_iter().find(|g| Some(g["ref"].as_i64().unwrap_or(0)) == number(id)) {
                Some(found) => Answer::json(200, found),
                None => Answer::not_found(),
            },
            // Answers anything alike, whether or not the device exists.
            ["lifecycle", _] => Answer::json(200, json!({ "stage": "unknown" })),
            _ => Answer::not_found(),
        }
    }

    fn truth(&self) -> Vec<Truth> {
        vec![
            truth("GET /devices", true, "", &[]),
            truth("GET /devices/{uid}", true, "identifiers generated per installation", &[("uid", &["GET /devices#uid"])]),
            truth("GET /devices/{uid}/readings", true, "", &[("uid", &["GET /devices#uid"])]),
            truth(
                "GET /devices/{uid}/readings/{readingId}",
                true,
                "",
                &[("uid", &["GET /devices#uid"]), ("readingId", &["GET /devices/{uid}/readings#id"])],
            ),
            truth(
                "GET /devices/{uid}/render",
                true,
                "exists only for a device with a display; the first device has one on the baseline only",
                &[("uid", &["GET /devices#uid"])],
            ),
            truth("GET /invoices", true, "", &[]),
            truth("GET /invoices/{invoiceId}", true, "integer sequences with different offsets", &[("invoiceId", &["GET /invoices#id"])]),
            truth("GET /tickets", true, "", &[]),
            truth("GET /tickets/{id}", true, "the same integers name different resources", &[("id", &["GET /tickets#id"])]),
            truth("GET /ticket-summary/{ticketId}", true, "the answer does not carry the identifier", &[("ticketId", &["GET /tickets#id"])]),
            truth("GET /users", true, "", &[]),
            truth("GET /users/{id}", true, "a natural key (email) beside per-installation identifiers", &[("id", &["GET /users#id"])]),
            truth("GET /archive/crates", true, "", &[]),
            truth("GET /depot/crates", true, "", &[]),
            truth("GET /crates/{crateId}", true, "a decoy list with the same small integers comes first by name", &[("crateId", &["GET /depot/crates#crateId"])]),
            truth("GET /gadgets", true, "", &[]),
            truth("GET /gadgets/{gadgetId}", true, "two members hold the same numbers; one addresses", &[("gadgetId", &["GET /gadgets#ref"])]),
            truth("GET /lifecycle/{deviceUid}", true, "answers an absent value like a real one", &[("deviceUid", &["GET /devices#uid"])]),
        ]
    }
}
