// SPDX-License-Identifier: MPL-2.0
import { all, choice, type Db, enqueue, fail, type Input, integer, mediaName, one, page, parse, type Row, str, string, strings, uid, write } from '../types.js'
import { requireDevice } from '../engine/device-physics.js'
import { now } from '../engine/world-clock.js'
import { mentions } from './im-domain.js'

const hashtags = (text: string) => [...new Set([...text.normalize('NFKC').matchAll(/#([^#\s@,，。！？!?:：()（）]{1,28})#?/gu)].map(m => m[1].toLowerCase()))]
const visibility = (v: unknown) => choice(v, ['public', 'friends', 'selected', 'private'])
function audience(db: Db, input: Input) {
  const ids = strings(input.visibleTo ?? [])
  for (const id of ids) one(db, 'SELECT id FROM accounts WHERE id=?', id)
  return JSON.stringify([...new Set(ids)])
}
function visible(db: Db, post: Row, viewer: string) {
  if (post.author === viewer || post.visibility === 'public') return true
  if (post.visibility === 'selected') {
    try { return strings(parse(post.visibleTo)).includes(viewer) } catch { return false }
  }
  if (post.visibility === 'friends') return !!db.prepare('SELECT 1 FROM friends WHERE a=min(?,?) AND b=max(?,?)').get(viewer, post.author, viewer, post.author)
  return false
}
function accessible(db: Db, id: string, viewer: string) {
  const post = db.prepare('SELECT * FROM posts WHERE id=?').get(id)
  if (!post || !visible(db, post, viewer)) fail('FORBIDDEN', '无法访问此动态。')
  return post
}
function indexPost(db: Db, id: string, text: string, at: number) {
  for (const tag of hashtags(text)) {
    write(db, `INSERT INTO social_hashtags(tag,postCount,heatScore,badge,updatedAt) VALUES (?,1,4,'new',?) ON CONFLICT(tag) DO UPDATE SET
      postCount=postCount+1,heatScore=heatScore+4,badge=CASE WHEN heatScore+4>=30 THEN 'boiling' WHEN heatScore+4>=10 THEN 'hot' ELSE 'new' END,updatedAt=excluded.updatedAt`, tag, at)
    write(db, 'INSERT INTO social_post_tags VALUES (?,?)', id, tag)
  }
}
export function seedPost(db: Db, id: string, author: string, text: string, at: number) {
  write(db, "INSERT INTO posts(id,author,text,visibility,at) VALUES (?,?,?,'public',?)", id, author, text, at);
  indexPost(db, id, text, at)
}
function bump(db: Db, id: string, weight: number, at: number) {
  write(db, `UPDATE social_hashtags SET interactionCount=interactionCount+?,heatScore=heatScore+?,
    badge=CASE WHEN heatScore+?>=30 THEN 'boiling' WHEN heatScore+?>=10 THEN 'hot' ELSE 'new' END,
    updatedAt=? WHERE tag IN (SELECT tag FROM social_post_tags WHERE postId=?)`, Math.sign(weight), weight, weight, weight, at, id)
}
function notify(db: Db, postId: string, author: string, text: string, at: number, also?: string) {
  const targets = new Set<string>(also ? [also] : [])
  for (const handle of mentions(text)) {
    const r = db.prepare('SELECT id FROM accounts WHERE handle=?').get(handle)
    if (r) targets.add(str(r, 'id'))
  }
  const post = one(db, 'SELECT * FROM posts WHERE id=?', postId)
  for (const target of targets) {
    if (target === author || !visible(db, post, target)) continue
    const owner = str(one(db, 'SELECT owner FROM accounts WHERE id=?', target), 'owner')
    write(db, 'INSERT INTO notices(actor,kind,ref,detail,at) VALUES (?,?,?,?,?)', owner, 'social', postId, '动态有新的互动。', at)
    enqueue(db, owner, '设备有新的动态通知。', at, 'device')
  }
}
const commentSql = `SELECT c.id,c.parent AS parentId,c.text,c.author,c.at,a.nickname AS authorName,b.nickname AS replyToAuthorName
  FROM comments c JOIN accounts a ON a.id=c.author LEFT JOIN comments p ON p.id=c.parent LEFT JOIN accounts b ON b.id=p.author WHERE c.post=?`
function card(db: Db, p: Row, viewer: string) {
  const id = str(p, 'id'), text = string(p.text, 'text', true), chars = [...text]
  const quote = p.quote ? db.prepare('SELECT * FROM posts WHERE id=?').get(p.quote) : undefined
  const counts = one(db, `SELECT (SELECT count(*) FROM comments WHERE post=?) AS commentTotalCount,
    (SELECT count(*) FROM post_interactions WHERE post=? AND kind='like') AS likes,(SELECT count(*) FROM post_interactions WHERE post=? AND kind='bookmark') AS bookmarks`, id, id, id)
  return {
    id, text, author: p.author, account: one(db, 'SELECT id,nickname,handle,avatar FROM accounts WHERE id=?', p.author), at: p.at, visibility: p.visibility,
    media: strings(parse(p.media)), views: p.views, ...counts, liked: !!db.prepare("SELECT 1 FROM post_interactions WHERE post=? AND actor=? AND kind='like'").get(id, viewer),
    bookmarked: !!db.prepare("SELECT 1 FROM post_interactions WHERE post=? AND actor=? AND kind='bookmark'").get(id, viewer),
    repostCount: all(db, 'SELECT * FROM posts WHERE quote=?', id).filter(q => visible(db, q, viewer)).length,
    quote: quote && visible(db, quote, viewer) ? { id: quote.id, author: quote.author, text: quote.text, media: strings(parse(quote.media)) } : null,
    isLongText: chars.length > 220 || text.split('\n').length > 7, excerptText: chars.slice(0, 220).join('').split('\n').slice(0, 7).join('\n'),
    previewComments: all(db, commentSql + ' ORDER BY (c.parent IS NOT NULL),c.at,c.rowid LIMIT 3', id)
  }
}
export function listTrendingTopics(db: Db, viewerId: string, limit = 15, at = now(db)) {
  const cutoff = at - 86400000
  const scores = new Map<string, { tag: string; heatScore: number; postCount: number; interactionCount: number; latest: number; sample: string; eventSource: string | null }>()
  const entry = (tag: string) => {
    let item = scores.get(tag)
    if (!item) {
      item = { tag, heatScore: 0, postCount: 0, interactionCount: 0, latest: 0, sample: '', eventSource: null };
      scores.set(tag, item)
    }
    return item
  }
  for (const r of all(db, `SELECT p.*,t.tag,(SELECT count(*) FROM comments c WHERE c.post=p.id AND c.at>=?) AS replies,
    (SELECT count(*) FROM post_interactions i WHERE i.post=p.id AND i.at>=?) AS interactions FROM social_post_tags t JOIN posts p ON p.id=t.postId
    WHERE p.at>=? OR replies>0 OR interactions>0`, cutoff, cutoff, cutoff)) {
    if (!visible(db, r, viewerId)) continue
    const e = entry(str(r, 'tag')), fresh = Number(r.at) >= cutoff ? 1 : 0
    e.postCount += fresh;
    e.interactionCount += Number(r.replies) + Number(r.interactions);
    e.heatScore += 4 * fresh + 3 * Number(r.replies) + 2 * Number(r.interactions)
    if (Number(r.at) >= e.latest) {
      e.latest = Number(r.at);
      e.sample = String(r.text).slice(0, 110)
    }
  }
  for (const r of all(db, 'SELECT s.tag,s.id,max(e.at) AS at FROM schedules s JOIN schedule_events e ON s.id=e.schedule WHERE e.at>=? GROUP BY s.tag', cutoff)) {
    const e = entry(str(r, 'tag'));
    e.heatScore += 4;
    e.latest = Math.max(e.latest, Number(r.at));
    e.eventSource = String(r.id)
  }
  return [...scores.values()].sort((a, b) => b.heatScore - a.heatScore || b.latest - a.latest || a.tag.localeCompare(b.tag)).slice(0, Math.min(limit, 15))
    .map((e, i) => ({ ...e, rank: i + 1, badge: e.heatScore >= 30 ? 'boiling' : e.heatScore >= 10 ? 'hot' : at - e.latest <= 86400000 ? 'new' : null }))
}
export function socialAction(db: Db, actor: string, action: string, input: Input, at: number) {
  requireDevice(db, actor, input.deviceId)
  const viewer = input.asAccountId === undefined ? actor : str(input, 'asAccountId')
  if (!db.prepare('SELECT 1 FROM accounts WHERE id=? AND owner=?').get(viewer, actor)) fail('FORBIDDEN', '此账号不属于当前角色。')
  if (action === 'createAlt') {
    const id = uid(), name = str(input, 'nickname'), handle = str(input, 'handle')
    write(db, 'INSERT INTO accounts(id,owner,nickname,handle) VALUES (?,?,?,?)', id, actor, name, handle)
    return { id, nickname: name, handle }
  }
  if (action === 'listAccounts') return all(db, 'SELECT id,nickname,handle,avatar FROM accounts WHERE owner=?', actor)
  if (action === 'trends') return listTrendingTopics(db, viewer, integer(input.limit ?? 15, 'limit', 1), at)
  if (action === 'follow') {
    const target = str(input, 'target')
    const deleted = write(db, 'DELETE FROM follows WHERE viewer=? AND target=?', viewer, target).changes
    if (!deleted) write(db, 'INSERT INTO follows VALUES (?,?)', viewer, target)
    return { following: !deleted }
  }
  if (action === 'listPosts') {
    const { limit, offset } = page(input), feed = choice(input.feed ?? 'all', ['all', 'topic', 'following', 'public'])
    const tag = feed === 'topic' ? str(input, 'topicTag').normalize('NFKC').replace(/^#|#$/gu, '').toLowerCase() : null
    const rows = all(db, `SELECT p.* FROM posts p WHERE (? IS NULL OR EXISTS(SELECT 1 FROM social_post_tags t WHERE t.postId=p.id AND t.tag=?))
      AND (?!='following' OR EXISTS(SELECT 1 FROM follows f WHERE f.viewer=? AND f.target=p.author)) AND (?!='public' OR p.visibility='public')
      ORDER BY p.at DESC,p.rowid DESC`, tag, tag, feed, viewer, feed)
    return rows.filter(p => visible(db, p, viewer)).slice(offset, offset + limit).map(p => card(db, p, viewer))
  }
  if (action === 'post' || action === 'repost') {
    const id = uid(), text = string(input.text ?? '', 'text', true), media = strings(input.media ?? []).map(mediaName)
    const quote = action === 'repost' ? str(accessible(db, str(input, 'postId'), viewer), 'id') : null
    if (!text.trim() && !media.length && !quote) fail('INVALID_INPUT', '请填写正文或添加媒体。')
    write(db, 'INSERT INTO posts(id,author,text,visibility,visibleTo,media,quote,at) VALUES (?,?,?,?,?,?,?,?)', id, viewer, text, visibility(input.visibility ?? 'public'), audience(db, input), JSON.stringify(media), quote, at)
    indexPost(db, id, text, at);
    notify(db, id, viewer, text, at)
    return { id }
  }
  const id = str(input, 'postId'), p = accessible(db, id, viewer)
  if (action === 'getPostThread') {
    const { offset, limit } = page(input)
    return { post: card(db, p, viewer), comments: all(db, commentSql + ' ORDER BY c.at,c.rowid LIMIT ? OFFSET ?', id, limit, offset) }
  }
  if (action === 'setVisibility') {
    if (p.author !== viewer) fail('FORBIDDEN', '无法修改此动态。')
    write(db, 'UPDATE posts SET visibility=?,visibleTo=? WHERE id=?', visibility(input.visibility), audience(db, input), id)
  } else if (action === 'comment') {
    const parent = input.parentId === undefined ? null : str(input, 'parentId')
    const reply = parent ? one(db, 'SELECT author FROM comments WHERE id=? AND post=?', parent, id) : p
    const text = str(input, 'text'), comment = uid()
    write(db, 'INSERT INTO comments VALUES (?,?,?,?,?,?)', comment, id, viewer, parent, text, at)
    bump(db, id, 3, at);
    notify(db, id, viewer, text, at, str(reply, 'author'))
    return { id: comment, parentId: parent }
  } else if (action === 'like' || action === 'bookmark') {
    const deleted = write(db, 'DELETE FROM post_interactions WHERE post=? AND actor=? AND kind=?', id, viewer, action).changes
    if (!deleted) write(db, 'INSERT INTO post_interactions VALUES (?,?,?,?)', id, viewer, action, at)
    bump(db, id, deleted ? -2 : 2, at)
    if (action === 'like' && !deleted) notify(db, id, viewer, '', at, str(p, 'author'))
  } else if (action === 'view') write(db, 'UPDATE posts SET views=views+1 WHERE id=?', id)
  else fail('UNKNOWN_ACTION', '未知动态操作。')
  return card(db, one(db, 'SELECT * FROM posts WHERE id=?', id), viewer)
}
