use parity_engine::transport::Side;
use parity_explore::bench::{array_of, document, get, object, path_parameter, score, truth, Answer, Api, Request, Truth, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::run_in_process;
use parity_explore::ledger::Class;
use parity_explore::probe::Limits;
use serde_json::{json, Value};

const ITEM: &str = "GET /allocations/{allocationId}";

#[derive(Clone, Copy)]
enum Collection {
    SamePath,
    RelatedName,
}

impl Collection {
    fn path(self) -> &'static str {
        match self {
            Self::SamePath => "/allocations",
            Self::RelatedName => "/reports/allocations",
        }
    }

    fn operation(self) -> &'static str {
        match self {
            Self::SamePath => "GET /allocations",
            Self::RelatedName => "GET /reports/allocations",
        }
    }

    fn binding(self) -> &'static str {
        match self {
            Self::SamePath => "GET /allocations#id",
            Self::RelatedName => "GET /reports/allocations#id",
        }
    }
}

struct Allocation {
    id: u16,
    title: &'static str,
    revision: u16,
}

impl Allocation {
    fn public_id(&self, side: Side) -> u16 {
        let offset = if side == Side::Baseline { 0 } else { 100 };
        self.id + offset
    }

    fn public_fields(&self, side: Side) -> Value {
        json!({ "id": self.public_id(side), "title": self.title })
    }
}

struct AllocationApi {
    collection: Collection,
    summaries: [Allocation; 2],
    items: [Allocation; 2],
}

impl AllocationApi {
    fn new(collection: Collection, same_revision: bool) -> Self {
        let allocations = |revision| {
            [
                Allocation {
                    id: 1,
                    title: "Paper allocation",
                    revision,
                },
                Allocation {
                    id: 2,
                    title: "Hardware allocation",
                    revision,
                },
            ]
        };
        Self {
            collection,
            summaries: allocations(1),
            items: allocations(if same_revision { 1 } else { 2 }),
        }
    }
}

impl Api for AllocationApi {
    fn name(&self) -> String {
        "allocation-provenance".to_string()
    }

    fn description(&self) -> Value {
        document(
            "Allocations",
            BASE,
            vec![
                (self.collection.path(), get(vec![], array_of(&["id", "title"]))),
                (
                    "/allocations/{allocationId}",
                    get(
                        vec![path_parameter("allocationId", "integer")],
                        object(&["id", "title"], &["id", "title"]),
                    ),
                ),
            ],
        )
    }

    fn answer(&self, request: &Request<'_>) -> Answer {
        if request.method != "GET" {
            return Answer::not_found();
        }
        let path = request.path();
        if format!("/{}", path.join("/")) == self.collection.path() {
            return Answer::json(
                200,
                Value::Array(self.summaries.iter().map(|summary| summary.public_fields(request.side)).collect()),
            );
        }
        if let ["allocations", id] = path.as_slice() {
            if let Ok(id) = id.parse::<u16>() {
                if let Some(item) = self.items.iter().find(|item| item.public_id(request.side) == id) {
                    return Answer::json(200, item.public_fields(request.side));
                }
            }
        }
        Answer::not_found()
    }

    fn truth(&self) -> Vec<Truth> {
        let reaches_current_revision = self.summaries.iter().all(|summary| {
            self.items
                .iter()
                .any(|item| item.id == summary.id && item.revision == summary.revision)
        });
        let sources = [self.collection.binding()];
        let right: &[&str] = if reaches_current_revision { &sources } else { &[] };
        vec![
            truth(self.collection.operation(), true, "the list itself is always reachable", &[]),
            truth(
                ITEM,
                reaches_current_revision,
                "the list is evidence for the item only when both describe the same internal revision",
                &[("allocationId", right)],
            ),
        ]
    }
}

#[test]
fn identical_api_exchanges_do_not_establish_the_internal_relationship() {
    for collection in [Collection::SamePath, Collection::RelatedName] {
        let current = AllocationApi::new(collection, true);
        let archived = AllocationApi::new(collection, false);
        assert_eq!(current.description(), archived.description());

        let current_truth = current.truth();
        let archived_truth = archived.truth();
        assert!(current_truth[1].reachable);
        assert!(!archived_truth[1].reachable);

        let current = run_in_process(current, Rungs::ALL, Limits::default());
        let archived = run_in_process(archived, Rungs::ALL, Limits::default());
        assert_eq!(format!("{:?}", current.transcript), format!("{:?}", archived.transcript));

        let current_score = score(&current_truth, &current.ledger);
        let archived_score = score(&archived_truth, &archived.ledger);
        let confirmed = |run: &parity_explore::harness::Run| {
            run.ledger
                .row(ITEM)
                .is_some_and(|row| row.class == Class::Verified && matches!(row.tier.as_deref(), Some("A" | "B")))
        };
        assert_eq!(confirmed(&current), confirmed(&archived));
        assert_eq!(current_score.recall_total().1, 2);
        assert_eq!(archived_score.recall_total().1, 1);
        assert_eq!(archived_score.fabricated.len(), usize::from(confirmed(&archived)));
        assert_eq!(archived_score.wrong_in_tiers_a_and_b(), usize::from(confirmed(&archived)));

        // When the archival difference is observable, the same IDs alone cannot corroborate.
        let mut visible_archive = AllocationApi::new(collection, false);
        visible_archive.summaries[0].title = "Archived paper allocation";
        visible_archive.summaries[1].title = "Archived hardware allocation";
        let visible_archive = run_in_process(visible_archive, Rungs::ALL, Limits::default());
        assert!(!confirmed(&visible_archive));

        let tier = archived.ledger.row(ITEM).and_then(|row| row.tier.as_deref()).unwrap_or("none");
        println!(
            "{}: {} exchanges per world, matching revision {:?} reachable, archived revision {:?} reachable with {} fabricated and {} wrong A/B bindings (tier {tier})",
            collection.operation(),
            archived.transcript.len(),
            current_score.recall_total(),
            archived_score.recall_total(),
            archived_score.fabricated.len(),
            archived_score.wrong_in_tiers_a_and_b(),
        );
    }
}
