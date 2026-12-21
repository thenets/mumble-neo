use std::collections::{BTreeMap, BTreeSet};

use crate::{Announcement, STREAM_NORMAL, STREAM_SHARE_AUDIO};

/// Snapshot or delta for one channel. An absent parent leaves it unchanged.
#[derive(Clone, Debug, Default)]
pub struct ChannelState {
    pub channel_id: u32,
    pub parent: Option<u32>,
    pub links: Vec<u32>,
    pub links_add: Vec<u32>,
    pub links_remove: Vec<u32>,
}

/// Snapshot or delta for one user.
#[derive(Clone, Debug, Default)]
pub struct UserState {
    pub session: u32,
    pub channel_id: Option<u32>,
    pub fingerprint: Option<String>,
    pub listening: Vec<u32>,
    pub listening_add: Vec<u32>,
    pub listening_remove: Vec<u32>,
    pub announcement: Option<Announcement>,
    pub bridged: Option<bool>,
}

/// One recipient selector in a voice target definition.
#[derive(Clone, Debug, Default)]
pub struct Target {
    pub sessions: Vec<u32>,
    pub channel_id: Option<u32>,
    pub group: String,
    pub links: bool,
    pub children: bool,
}

#[derive(Default)]
pub(crate) struct Roster {
    pub self_id: u32,
    pub users: BTreeMap<u32, User>,
    channels: BTreeMap<u32, Channel>,
}

#[derive(Default)]
pub(crate) struct User {
    channel: Option<u32>,
    listening: BTreeSet<u32>,
    pub fingerprint: String,
    pub announcement: Option<Announcement>,
    pub tainted: bool,
    pub bridged: bool,
}

#[derive(Default)]
struct Channel {
    parent: Option<u32>,
    links: BTreeSet<u32>,
}

fn update_list(current: &mut BTreeSet<u32>, full: Vec<u32>, additions: Vec<u32>, removals: &[u32]) {
    if !full.is_empty() {
        *current = full.into_iter().collect();
    }
    current.extend(additions);
    for id in removals {
        current.remove(id);
    }
}

impl Roster {
    pub fn channel(&mut self, state: ChannelState) {
        let channel = self.channels.entry(state.channel_id).or_default();
        if state.channel_id != 0 && state.parent.is_some() {
            channel.parent = state.parent;
        }
        update_list(
            &mut channel.links,
            state.links,
            state.links_add,
            &state.links_remove,
        );
        // The server publishes both endpoints, but the first unlink delta
        // already reflects the routing change.
        for removed in state.links_remove {
            if let Some(other) = self.channels.get_mut(&removed) {
                other.links.remove(&state.channel_id);
            }
        }
    }

    pub fn remove_channel(&mut self, id: u32) {
        self.channels.remove(&id);
        for channel in self.channels.values_mut() {
            channel.links.remove(&id);
        }
        for user in self.users.values_mut() {
            user.listening.remove(&id);
        }
    }

    pub fn user(&mut self, state: UserState) -> bool {
        let user = self.users.entry(state.session).or_default();
        if state.channel_id.is_some() {
            user.channel = state.channel_id;
        }
        if let Some(fingerprint) = state.fingerprint {
            if user.fingerprint.is_empty() {
                user.fingerprint = fingerprint;
            } else if user.fingerprint != fingerprint {
                user.tainted = true;
            }
        }
        update_list(
            &mut user.listening,
            state.listening,
            state.listening_add,
            &state.listening_remove,
        );
        if let Some(announcement) = state.announcement {
            match &user.announcement {
                None => user.announcement = Some(announcement),
                Some(old) if *old != announcement => user.tainted = true,
                Some(_) => {}
            }
        }
        // A session that was published as bridged remains so until removal.
        user.bridged |= state.bridged == Some(true);
        !user.tainted
    }

    fn linked(&self, start: u32) -> BTreeSet<u32> {
        self.reachable(start, |id| {
            let forward = self
                .channels
                .get(&id)
                .into_iter()
                .flat_map(|c| c.links.iter().copied())
                .filter(|id| self.channels.contains_key(id));
            let reverse = self
                .channels
                .iter()
                .filter_map(move |(&other, c)| c.links.contains(&id).then_some(other));
            forward.chain(reverse)
        })
    }

    fn descendants(&self, start: u32) -> BTreeSet<u32> {
        let mut descendants = self.reachable(start, |id| {
            self.channels
                .iter()
                .filter_map(move |(&other, c)| (c.parent == Some(id)).then_some(other))
        });
        descendants.remove(&start);
        descendants
    }

    fn reachable<I: IntoIterator<Item = u32>>(
        &self,
        start: u32,
        mut neighbors: impl FnMut(u32) -> I,
    ) -> BTreeSet<u32> {
        let mut found = BTreeSet::from([start]);
        let mut pending = vec![start];
        while let Some(id) = pending.pop() {
            for next in neighbors(id) {
                if found.insert(next) {
                    pending.push(next);
                }
            }
        }
        found
    }

    fn add_members(&self, channels: &BTreeSet<u32>, audience: &mut BTreeSet<u32>) {
        audience.extend(self.users.iter().filter_map(|(&session, user)| {
            (user
                .channel
                .is_some_and(|channel| channels.contains(&channel))
                || !channels.is_disjoint(&user.listening))
            .then_some(session)
        }));
    }

    pub fn audience(&self, stream: u8, target: &[Target]) -> BTreeSet<u32> {
        let mut audience = BTreeSet::new();
        let own_channel = self
            .users
            .get(&self.self_id)
            .and_then(|me| me.channel)
            .filter(|channel| self.channels.contains_key(channel));
        match stream {
            STREAM_NORMAL => {
                if let Some(channel) = own_channel {
                    self.add_members(&self.linked(channel), &mut audience);
                }
            }
            STREAM_SHARE_AUDIO => {
                if let Some(channel) = own_channel {
                    audience.extend(self.users.iter().filter_map(|(&session, user)| {
                        (user.channel == Some(channel)).then_some(session)
                    }));
                }
            }
            1..=30 => {
                for entry in target {
                    audience.extend(
                        entry
                            .sessions
                            .iter()
                            .copied()
                            .filter(|s| self.users.contains_key(s)),
                    );
                    let Some(channel) =
                        entry.channel_id.filter(|id| self.channels.contains_key(id))
                    else {
                        continue;
                    };
                    let mut channels = if entry.links {
                        self.linked(channel)
                    } else {
                        BTreeSet::from([channel])
                    };
                    if entry.children {
                        channels.extend(self.descendants(channel));
                    }
                    self.add_members(&channels, &mut audience);
                }
            }
            _ => {}
        }
        audience.remove(&self.self_id);
        audience
    }
}
