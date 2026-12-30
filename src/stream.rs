use crate::{
    Host, Installation, PROTOCOL, ProviderReport, ScanReport, scan_provider_with_inventory,
};
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ScanEvent {
    ScanStarted {
        protocol: u32,
        providers: Vec<String>,
        diagnostics: Vec<String>,
    },
    ProviderStarted {
        provider: String,
    },
    ProviderInventory {
        provider: String,
        items: Vec<Installation>,
    },
    ProviderFinished {
        provider: ProviderReport,
    },
    ScanFinished,
}

impl Host {
    /// Deliver validated inventories and provider reports as they arrive. Two
    /// independent providers can run concurrently. The returned report follows
    /// catalog order, like `scan`. Events are delivered on the calling thread.
    pub fn scan_stream(
        &self,
        selected: Option<&str>,
        timeout: Duration,
        mut emit: impl FnMut(&ScanEvent) -> Result<(), String>,
    ) -> Result<ScanReport, String> {
        let providers = self.providers(selected)?;
        emit(&ScanEvent::ScanStarted {
            protocol: PROTOCOL,
            providers: providers.iter().map(|p| p.id.clone()).collect(),
            diagnostics: self.diagnostics.clone(),
        })?;

        let next = AtomicUsize::new(0);
        let mut reports = thread::scope(|scope| -> Result<Vec<ProviderReport>, String> {
            // Backpressure the producers if the consumer writes to a slow pipe.
            let (tx, rx) = mpsc::sync_channel(0);
            for _ in 0..providers.len().min(2) {
                let tx = tx.clone();
                let providers = &providers;
                let next = &next;
                scope.spawn(move || {
                    while let Some(p) = providers.get(next.fetch_add(1, Ordering::Relaxed)) {
                        if tx
                            .send(ScanEvent::ProviderStarted {
                                provider: p.id.clone(),
                            })
                            .is_err()
                        {
                            break;
                        }
                        let report = scan_provider_with_inventory(p, timeout, |items| {
                            tx.send(ScanEvent::ProviderInventory {
                                provider: p.id.clone(),
                                items: items.to_vec(),
                            })
                            .is_ok()
                        });
                        if tx
                            .send(ScanEvent::ProviderFinished { provider: report })
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            }
            drop(tx);
            let mut reports = Vec::with_capacity(providers.len());
            for event in rx {
                emit(&event)?;
                if let ScanEvent::ProviderFinished { provider } = event {
                    reports.push(provider);
                }
            }
            Ok(reports)
        })?;
        reports.sort_unstable_by(|a, b| a.provider.cmp(&b.provider));
        emit(&ScanEvent::ScanFinished)?;
        Ok(ScanReport {
            protocol: PROTOCOL,
            providers: reports,
            diagnostics: self.diagnostics.clone(),
        })
    }
}
