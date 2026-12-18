// SPDX-License-Identifier: MPL-2.0
import { type Db, fail, one } from '../types.js'

// Only these tables travel with a cartridge. Turn credentials and in-flight dispatches are local.
export const worldTables = [
  'world', 'nodes', 'world_edges', 'actors', 'devices', 'facts', 'lore', 'schedules', 'schedule_events', 'journeys', 'encounters',
  'channels', 'members', 'friends', 'actor_relationships', 'messages', 'shares', 'accounts', 'follows', 'posts', 'comments',
  'post_interactions', 'social_hashtags', 'social_post_tags', 'profile_history', 'notices', 'gm_turn_traces', 'narrative', 'narrative_witnesses', 'object_effects', 'stage_heads', 'media_access', 'pending_intents', 'wake_signals',
] as const
export function migrateWorld(db: Db) {
  const version = one(db, 'PRAGMA user_version').user_version
  if (version === 1) return
  if (version !== 0) fail('UNSUPPORTED_VERSION', '此世界需要更新的引擎。')
  db.exec(`
    CREATE TABLE IF NOT EXISTS world(player TEXT NOT NULL,title TEXT NOT NULL,template TEXT NOT NULL,timezone TEXT NOT NULL,worldAt INTEGER NOT NULL,wallAt INTEGER NOT NULL,
      processedAt INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,developerMode INTEGER NOT NULL DEFAULT 0 CHECK(developerMode IN(0,1)),
      covertEnabled INTEGER NOT NULL DEFAULT 0 CHECK(covertEnabled IN(0,1)));
    CREATE TABLE nodes(id TEXT PRIMARY KEY,parent TEXT REFERENCES nodes DEFERRABLE INITIALLY DEFERRED,level INTEGER NOT NULL CHECK(level BETWEEN 1 AND 5),
      name TEXT NOT NULL,x REAL NOT NULL,y REAL NOT NULL,outdoors INTEGER NOT NULL,objects TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(objects)));
    CREATE TABLE world_edges(src TEXT REFERENCES nodes,dst TEXT REFERENCES nodes,points TEXT NOT NULL CHECK(json_valid(points)),meters REAL NOT NULL CHECK(meters>0),PRIMARY KEY(src,dst));
    CREATE TABLE actors(id TEXT PRIMARY KEY,nickname TEXT NOT NULL,handle TEXT UNIQUE NOT NULL,avatar TEXT NOT NULL DEFAULT '',signature TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '',banner TEXT NOT NULL DEFAULT '',profileTheme TEXT NOT NULL DEFAULT '',persona TEXT NOT NULL,memory TEXT NOT NULL DEFAULT '',
      height REAL NOT NULL CHECK(height>0),legRatio REAL NOT NULL DEFAULT 0.47 CHECK(legRatio>0 AND legRatio<=1),node TEXT NOT NULL REFERENCES nodes);
    CREATE TABLE devices(id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES actors,name TEXT NOT NULL,formFactor TEXT NOT NULL,osSkin TEXT NOT NULL,
      carriedByActorId TEXT REFERENCES actors,placedAtNodeId TEXT REFERENCES nodes,battery INTEGER NOT NULL DEFAULT 100 CHECK(battery BETWEEN 0 AND 100),
      charging INTEGER NOT NULL DEFAULT 0,powerOn INTEGER NOT NULL DEFAULT 1,network TEXT NOT NULL DEFAULT 'Wi-Fi',installedApps TEXT NOT NULL CHECK(json_valid(installedApps)),
      wallpaper TEXT NOT NULL DEFAULT '',CHECK(carriedByActorId IS NULL OR placedAtNodeId IS NULL));
    CREATE TABLE facts(id TEXT PRIMARY KEY,truth TEXT NOT NULL,views TEXT NOT NULL CHECK(json_valid(views)));
    CREATE TABLE lore(id TEXT PRIMARY KEY,text TEXT NOT NULL,triggers TEXT NOT NULL CHECK(json_valid(triggers)));
    CREATE TABLE schedules(id TEXT PRIMARY KEY,minute INTEGER NOT NULL CHECK(minute BETWEEN 0 AND 1439),tag TEXT NOT NULL);
    CREATE TABLE schedule_events(day TEXT NOT NULL,schedule TEXT REFERENCES schedules,at INTEGER NOT NULL,PRIMARY KEY(day,schedule));
    CREATE TABLE journeys(actor TEXT PRIMARY KEY REFERENCES actors,destination TEXT REFERENCES nodes,path TEXT NOT NULL,startAt INTEGER NOT NULL,endAt INTEGER NOT NULL CHECK(endAt>startAt),sampledAt INTEGER NOT NULL);
    CREATE TABLE encounters(actorA TEXT REFERENCES actors,actorB TEXT REFERENCES actors,at INTEGER NOT NULL,PRIMARY KEY(actorA,actorB));
    CREATE TABLE channels(id TEXT PRIMARY KEY,kind TEXT NOT NULL,name TEXT NOT NULL,dormant INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE members(channel TEXT REFERENCES channels,actor TEXT REFERENCES actors,muted INTEGER NOT NULL DEFAULT 0,readSeq INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(channel,actor));
    CREATE TABLE friends(a TEXT REFERENCES actors,b TEXT REFERENCES actors,PRIMARY KEY(a,b),CHECK(a<b));
    CREATE TABLE actor_relationships(a TEXT REFERENCES actors,b TEXT REFERENCES actors,source TEXT NOT NULL,PRIMARY KEY(a,b),CHECK(a<b));
    CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,channel TEXT NOT NULL REFERENCES channels,actor TEXT NOT NULL REFERENCES actors,kind TEXT NOT NULL,
      body TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),at INTEGER NOT NULL,recalled INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX messages_channel ON messages(channel,seq);
    CREATE TABLE shares(sender TEXT REFERENCES actors,recipient TEXT REFERENCES actors,mode TEXT NOT NULL,node TEXT REFERENCES nodes,untilAt INTEGER,
      PRIMARY KEY(sender,recipient,mode));
    CREATE TABLE accounts(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES actors,nickname TEXT NOT NULL,handle TEXT NOT NULL UNIQUE,avatar TEXT NOT NULL DEFAULT '');
    CREATE TABLE follows(viewer TEXT REFERENCES accounts,target TEXT REFERENCES accounts,PRIMARY KEY(viewer,target));
    CREATE TABLE posts(id TEXT PRIMARY KEY,author TEXT NOT NULL REFERENCES accounts,text TEXT NOT NULL,visibility TEXT NOT NULL,visibleTo TEXT NOT NULL DEFAULT '[]'
      CHECK(json_valid(visibleTo)),media TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(media)),quote TEXT REFERENCES posts,views INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL);
    CREATE INDEX posts_at ON posts(at DESC,id);
    CREATE TABLE comments(id TEXT PRIMARY KEY,post TEXT NOT NULL REFERENCES posts,author TEXT NOT NULL REFERENCES accounts,parent TEXT REFERENCES comments,text TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE INDEX comments_post ON comments(post,at);
    CREATE TABLE post_interactions(post TEXT REFERENCES posts,actor TEXT REFERENCES accounts,kind TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(post,actor,kind));
    CREATE TABLE social_hashtags(tag TEXT PRIMARY KEY,postCount INTEGER NOT NULL DEFAULT 0,interactionCount INTEGER NOT NULL DEFAULT 0,heatScore REAL NOT NULL DEFAULT 0,
      badge TEXT,eventSource TEXT,updatedAt INTEGER NOT NULL);
    CREATE TABLE social_post_tags(postId TEXT REFERENCES posts,tag TEXT REFERENCES social_hashtags,PRIMARY KEY(postId,tag));
    CREATE TABLE profile_history(seq INTEGER PRIMARY KEY,actor TEXT REFERENCES actors,field TEXT NOT NULL,oldValue TEXT NOT NULL,newValue TEXT NOT NULL,mediaId TEXT,at INTEGER NOT NULL);
    CREATE TABLE notices(seq INTEGER PRIMARY KEY,actor TEXT REFERENCES actors,kind TEXT NOT NULL,ref TEXT NOT NULL,detail TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE gm_turn_traces(id TEXT PRIMARY KEY,node TEXT REFERENCES nodes,intents TEXT NOT NULL,lanes TEXT NOT NULL,settlement TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE narrative(id TEXT PRIMARY KEY,parent TEXT REFERENCES narrative,node TEXT NOT NULL REFERENCES nodes,actor TEXT REFERENCES actors,text TEXT NOT NULL,
      trace TEXT REFERENCES gm_turn_traces,at INTEGER NOT NULL);
    CREATE TABLE stage_heads(node TEXT PRIMARY KEY REFERENCES nodes,head TEXT REFERENCES narrative);
    CREATE TABLE narrative_witnesses(line TEXT REFERENCES narrative,actor TEXT REFERENCES actors,PRIMARY KEY(line,actor));
    CREATE TABLE object_effects(line TEXT PRIMARY KEY REFERENCES narrative,name TEXT NOT NULL,effect TEXT NOT NULL CHECK(effect IN('hold','release','use')));
    CREATE TABLE media_access(actor TEXT REFERENCES actors,mediaId TEXT NOT NULL,PRIMARY KEY(actor,mediaId));
    CREATE TABLE pending_intents(actor TEXT PRIMARY KEY REFERENCES actors,node TEXT REFERENCES nodes,kind TEXT NOT NULL,text TEXT NOT NULL,object TEXT,at INTEGER NOT NULL,effect TEXT NOT NULL);
    CREATE TABLE actor_bindings(actor TEXT PRIMARY KEY REFERENCES actors,session TEXT UNIQUE NOT NULL);
    CREATE TABLE agent_events(revision INTEGER PRIMARY KEY,domain TEXT NOT NULL);
    CREATE TABLE wake_signals(actor TEXT REFERENCES actors,source TEXT NOT NULL CHECK(source IN('stage','device')),reason TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(actor,source));
    CREATE TABLE wakes(actor TEXT PRIMARY KEY REFERENCES actors,reason TEXT NOT NULL,at INTEGER NOT NULL,
      lease TEXT,hostTurn TEXT,followupMedia TEXT,failed TEXT,source TEXT NOT NULL DEFAULT 'stage');
    PRAGMA user_version=1;`)
}
