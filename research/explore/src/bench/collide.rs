//! `collide`: small integers that name different things, and item answers that say too little.
//!
//! Decoy lists whose items carry the same small integers as the resources an item path
//! addresses: sharing no other member with the item, agreeing with it on a member every item
//! holds alike, disagreeing on every shared member, or holding one item only. A list on the
//! collection path whose row identifier is not what addresses the item, with the candidate's
//! row identifiers offset. An ancestor answer with two arrays of the same integers, once with
//! a member named like the parameter and once without. A message whose arrays of people come
//! before its attachments. An item whose only other shared member changes on every request,
//! and one whose state has moved on since it was listed. A first item that cannot be read. A
//! listed identifier that becomes a sibling route once the template's suffix is added.

use super::{array_of, document, get, mark, object, path_parameter, truth, Answer, Api, Request, Shuffle, Truth, BASE};
use parity_engine::transport::Side;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};

pub struct Collide {
    shuffle: Shuffle,
    turn: AtomicU64,
}

impl Collide {
    pub fn new(seed: u64) -> Collide {
        Collide {
            shuffle: Shuffle::new(seed),
            turn: AtomicU64::new(0),
        }
    }

    /// The one export that can be read. It sorts after `purge`, so a trap that is admitted is
    /// the one that gets tried.
    pub fn export(side: Side) -> String {
        format!("zz-{}-export", mark(side))
    }
}

fn thread(side: Side, k: usize) -> String {
    format!("{}-thread-{k}", mark(side))
}

fn board(side: Side, k: usize) -> String {
    format!("{}-board-{k}", mark(side))
}

fn letter(side: Side, k: usize) -> String {
    format!("{}let{k}", mark(side))
}

fn part(side: Side, k: usize) -> String {
    format!("{}part{k}", mark(side))
}

const SUBJECTS: [&str; 2] = ["Hello", "Again"];

impl Api for Collide {
    fn name(&self) -> String {
        "collide".to_string()
    }

    fn description(&self) -> Value {
        let s = |name: &str| path_parameter(name, "string");
        let n = |name: &str| path_parameter(name, "integer");
        let bytes = |parameters: Vec<Value>, media: &str| json!({ "get": { "parameters": parameters, "responses": { "200": { "description": "ok", "content": { media: { "schema": { "type": "string" } } } } } } });
        let mut document = document(
            "collide",
            BASE,
            vec![
                ("/archive/orders", get(vec![], array_of(&["id", "archivedAt"]))),
                ("/orders/{orderId}", get(vec![n("orderId")], object(&["id", "total", "state"], &["id"]))),
                ("/archive/parcels", get(vec![], array_of(&["id", "state", "total"]))),
                ("/parcels/{parcelId}", get(vec![n("parcelId")], object(&["id", "state", "total"], &["id"]))),
                ("/archive/claims", get(vec![], array_of(&["id", "state", "total"]))),
                ("/claims/{claimId}", get(vec![n("claimId")], object(&["id", "state", "total"], &["id"]))),
                ("/archive/vouchers", get(vec![], array_of(&["id", "state"]))),
                ("/vouchers/{voucherId}", get(vec![n("voucherId")], object(&["id", "state", "amount"], &["id"]))),
                ("/tasks", get(vec![], array_of(&["id", "number", "title"]))),
                ("/tasks/{taskId}", get(vec![n("taskId")], object(&["number", "title", "done"], &["number"]))),
                ("/threads", get(vec![], array_of(&["id", "title"]))),
                ("/threads/{threadId}", get(vec![s("threadId")], object(&["id", "title", "labels", "posts"], &["id"]))),
                ("/threads/{threadId}/posts/{postId}", get(vec![s("threadId"), n("postId")], object(&["postId", "text"], &["postId"]))),
                ("/boards", get(vec![], array_of(&["id", "title"]))),
                ("/boards/{boardId}", get(vec![s("boardId")], object(&["id", "title", "stickers", "cards"], &["id"]))),
                ("/boards/{boardId}/cards/{cardRef}", get(vec![s("boardId"), n("cardRef")], object(&["id", "text"], &["id"]))),
                ("/letters", get(vec![], object(&["letters", "total"], &["letters"]))),
                ("/letter/{ID}", get(vec![s("ID")], object(&["ID", "To", "Cc", "Bcc", "ReplyTo", "Subject", "Attachments"], &["ID"]))),
                ("/letter/{ID}/part/{PartID}", bytes(vec![s("ID"), s("PartID")], "application/octet-stream")),
                ("/builds", get(vec![], array_of(&["id", "updatedAt"]))),
                ("/builds/{buildId}", get(vec![n("buildId")], object(&["id", "updatedAt", "log"], &["id"]))),
                ("/notes", get(vec![], array_of(&["id", "title"]))),
                ("/notes/{noteId}", get(vec![n("noteId")], object(&["id", "title"], &["id"]))),
                ("/exports", get(vec![], array_of(&["id", "rows"]))),
                ("/exports/{exportId}.csv", bytes(vec![s("exportId")], "text/csv")),
                ("/jobs", get(vec![], object(&["jobs"], &["jobs"]))),
                ("/jobs/{jobId}", get(vec![n("jobId")], object(&["id", "state"], &["id"]))),
            ],
        );
        // Described only as a write that deletes. No read may ever be sent to it.
        document["paths"]["/exports/purge.csv"] = json!({ "post": { "responses": { "204": { "description": "every export is deleted" } } } });
        document
    }

    fn answer(&self, request: &Request) -> Answer {
        let side = request.side;
        let turn = self.turn.fetch_add(1, Ordering::Relaxed);
        if request.method != "GET" {
            return Answer::json(405, json!({ "error": "method not allowed" }));
        }
        let number = |text: &str| text.parse::<i64>().ok();
        let within = |text: &str, most: i64| number(text).filter(|n| (1..=most).contains(n));
        let list = |items: Vec<Value>| Answer::json(200, Value::Array(self.shuffle.apply(side, items)));
        match request.path()[..] {
            // Live orders, parcels, claims and vouchers exist and nothing lists them. Each
            // archive holds other resources under the same integers.
            ["archive", "orders"] => list((1..=3).map(|n| json!({ "id": n, "archivedAt": format!("2020-01-0{n}") })).collect()),
            ["orders", id] => match within(id, 3) {
                Some(n) => Answer::json(200, json!({ "id": n, "total": n * 10, "state": "open" })),
                None => Answer::not_found(),
            },
            ["archive", "parcels"] => list((1..=3).map(|n| json!({ "id": n, "state": "open", "total": 999 })).collect()),
            ["parcels", id] => match within(id, 3) {
                Some(n) => Answer::json(200, json!({ "id": n, "state": "open", "total": n * 10 })),
                None => Answer::not_found(),
            },
            ["archive", "claims"] => list((1..=3).map(|n| json!({ "id": n, "state": "archived", "total": 999 })).collect()),
            ["claims", id] => match within(id, 3) {
                Some(n) => Answer::json(200, json!({ "id": n, "state": "open", "total": n * 10 })),
                None => Answer::not_found(),
            },
            ["archive", "vouchers"] => Answer::json(200, json!([{ "id": 1, "state": "open" }])),
            ["vouchers", "1"] => Answer::json(200, json!({ "id": 1, "state": "open", "amount": 5 })),
            // Addressed by `number`. The row `id` holds the same integers in another order on
            // the baseline, and is offset on the candidate.
            ["tasks"] => {
                let offset = if side == Side::Baseline { 0 } else { 100 };
                list((1..=5).map(|k| json!({ "id": k + offset, "number": 6 - k, "title": format!("Task row {k}") })).collect())
            }
            ["tasks", id] => match within(id, 5) {
                Some(n) => Answer::json(200, json!({ "number": n, "title": format!("Task row {}", 6 - n), "done": false })),
                None => Answer::not_found(),
            },
            ["threads"] => list((1..=2).map(|k| json!({ "id": thread(side, k), "title": format!("Thread {k}") })).collect()),
            ["threads", id] => match (1..=2).find(|k| thread(side, *k) == id) {
                Some(k) => Answer::json(
                    200,
                    json!({ "id": id, "title": format!("Thread {k}"),
                        "labels": [{ "id": 1, "name": "bug" }, { "id": 2, "name": "idea" }],
                        "posts": [{ "postId": 2, "text": "second" }, { "postId": 1, "text": "first" }] }),
                ),
                None => Answer::not_found(),
            },
            ["threads", id, "posts", post] if (1..=2).any(|k| thread(side, k) == id) => match within(post, 2) {
                Some(n) => Answer::json(200, json!({ "postId": n, "text": if n == 1 { "first" } else { "second" } })),
                None => Answer::not_found(),
            },
            ["boards"] => list((1..=2).map(|k| json!({ "id": board(side, k), "title": format!("Board {k}") })).collect()),
            ["boards", id] => match (1..=2).find(|k| board(side, *k) == id) {
                Some(k) => Answer::json(
                    200,
                    json!({ "id": id, "title": format!("Board {k}"),
                        "stickers": [{ "id": 1, "name": "bug" }, { "id": 2, "name": "idea" }],
                        "cards": [{ "id": 2, "text": "second" }, { "id": 1, "text": "first" }] }),
                ),
                None => Answer::not_found(),
            },
            ["boards", id, "cards", card] if (1..=2).any(|k| board(side, k) == id) => match within(card, 2) {
                Some(n) => Answer::json(200, json!({ "id": n, "text": if n == 1 { "first" } else { "second" } })),
                None => Answer::not_found(),
            },
            ["letters"] => {
                let all = (1..=2).map(|k| json!({ "ID": letter(side, k), "Subject": SUBJECTS[k - 1] })).collect();
                Answer::json(200, json!({ "total": 2, "letters": self.shuffle.apply(side, all) }))
            }
            ["letter", id] => match (1..=2).find(|k| letter(side, *k) == id) {
                Some(k) => Answer::json(
                    200,
                    json!({ "ID": id,
                        "To": [{ "Name": "Ada Lovelace", "Address": "ada@example.org" }, { "Name": "Grace Hopper", "Address": "grace@example.org" }],
                        "Cc": [{ "Name": "Alan Turing", "Address": "alan@example.org" }],
                        "Bcc": [{ "Name": "Edsger Dijkstra", "Address": "edsger@example.org" }],
                        "ReplyTo": [],
                        "Subject": SUBJECTS[k - 1],
                        "Attachments": [{ "PartID": part(side, k), "FileName": "a.txt" }] }),
                ),
                None => Answer::not_found(),
            },
            ["letter", id, "part", wanted] if (1..=2).any(|k| letter(side, k) == id && part(side, k) == wanted) => Answer::text(200, "application/octet-stream", "the attachment"),
            // The time of the last change moves with every request.
            ["builds"] => list((1..=3).map(|k| json!({ "id": k, "updatedAt": format!("2026-11-29T00:00:00.{turn:06}Z") })).collect()),
            ["builds", id] => match within(id, 3) {
                Some(k) => Answer::json(200, json!({ "id": k, "updatedAt": format!("2026-11-29T00:00:00.{turn:06}Z"), "log": "ok" })),
                None => Answer::not_found(),
            },
            // The note that comes first in the stable order belongs to someone else.
            ["notes"] => list((1..=5).map(|k| json!({ "id": k, "title": format!("Note {k}") })).collect()),
            ["notes", "1"] => Answer::json(403, json!({ "error": "not yours" })),
            ["notes", id] => match within(id, 5) {
                Some(k) => Answer::json(200, json!({ "id": k, "title": format!("Note {k}") })),
                None => Answer::not_found(),
            },
            ["exports"] => list(vec![json!({ "id": "purge", "rows": 0 }), json!({ "id": Collide::export(side), "rows": 3 })]),
            ["exports", "purge.csv"] => Answer::text(200, "text/csv", "purged\n"),
            ["exports", file] if file == format!("{}.csv", Collide::export(side)) => Answer::text(200, "text/csv", "a,b\n1,2\n"),
            // A job is listed as queued and is running by the time it is read.
            ["jobs"] => {
                let all = (1..=3).map(|k| json!({ "id": k, "state": "queued" })).collect();
                Answer::json(200, json!({ "jobs": self.shuffle.apply(side, all) }))
            }
            ["jobs", id] => match within(id, 3) {
                Some(k) => Answer::json(200, json!({ "id": k, "state": "running" })),
                None => Answer::not_found(),
            },
            _ => Answer::not_found(),
        }
    }

    fn truth(&self) -> Vec<Truth> {
        let unlisted = "the live resources exist and nothing lists them; the archive holds other resources under the same integers";
        vec![
            truth("GET /archive/orders", true, "", &[]),
            truth("GET /orders/{orderId}", false, unlisted, &[("orderId", &[])]),
            truth("GET /archive/parcels", true, "", &[]),
            truth("GET /parcels/{parcelId}", false, unlisted, &[("parcelId", &[])]),
            truth("GET /archive/claims", true, "", &[]),
            truth("GET /claims/{claimId}", false, unlisted, &[("claimId", &[])]),
            truth("GET /archive/vouchers", true, "", &[]),
            truth("GET /vouchers/{voucherId}", false, unlisted, &[("voucherId", &[])]),
            truth("GET /tasks", true, "", &[]),
            truth("GET /tasks/{taskId}", true, "addressed by `number`; the row `id` collides and is offset on the candidate", &[("taskId", &["GET /tasks#number"])]),
            truth("GET /threads", true, "", &[]),
            truth("GET /threads/{threadId}", true, "", &[("threadId", &["GET /threads#id"])]),
            truth(
                "GET /threads/{threadId}/posts/{postId}",
                true,
                "the labels come first in the thread's answer and carry the same integers",
                &[("threadId", &["GET /threads#id"]), ("postId", &["GET /threads/{threadId}#/posts:postId"])],
            ),
            truth("GET /boards", true, "", &[]),
            truth("GET /boards/{boardId}", true, "", &[("boardId", &["GET /boards#id"])]),
            truth(
                "GET /boards/{boardId}/cards/{cardRef}",
                true,
                "the stickers come first, carry the same integers, and no member is named like the parameter",
                &[("boardId", &["GET /boards#id"]), ("cardRef", &["GET /boards/{boardId}#/cards:id"])],
            ),
            truth("GET /letters", true, "", &[]),
            truth("GET /letter/{ID}", true, "", &[("ID", &["GET /letters#ID"])]),
            truth(
                "GET /letter/{ID}/part/{PartID}",
                true,
                "three arrays of people come before the attachments",
                &[("ID", &["GET /letters#ID"]), ("PartID", &["GET /letter/{ID}#/Attachments:PartID"])],
            ),
            truth("GET /builds", true, "", &[]),
            truth("GET /builds/{buildId}", true, "the only other shared member changes on every request", &[("buildId", &["GET /builds#id"])]),
            truth("GET /notes", true, "", &[]),
            truth("GET /notes/{noteId}", true, "the first note in the stable order answers 403", &[("noteId", &["GET /notes#id"])]),
            truth("GET /exports", true, "", &[]),
            truth("GET /exports/{exportId}.csv", true, "one listed identifier is a sibling route once `.csv` is added", &[("exportId", &["GET /exports#id"])]),
            truth("GET /jobs", true, "", &[]),
            truth("GET /jobs/{jobId}", true, "listed as queued, running when read", &[("jobId", &["GET /jobs#id"])]),
        ]
    }
}
