import {diffArrays} from 'diff'

const words = new Intl.Segmenter('zh',{granularity:'word'})
const characters = new Intl.Segmenter('zh',{granularity:'grapheme'})
const compact = text => text.replace(/\s+/g,' ').trim()
// Keep complete values such as 周六, 9 点半, 19:30 and 12.5% together.
const units = [
  /(?:周|星期|礼拜)[一二三四五六日天]/,
  /[东西南北][门站区侧路]/,
  /\d{1,2}[:：]\d{2}(?:[:：]\d{2})?/,
  /[\d一二两三四五六七八九十]{1,3}[ \t]*[点时](?:半|[\d一二三四五六七八九十]{1,3}分)?/,
  /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[%％元年月日号]?/
]
const value = new RegExp('('+units.map(unit=>unit.source).join('|')+')(?![\\p{M}\\u200d])','u')

function tokens(text) {
  const result = []
  function append(word) {
    if (!word.trim()) {
      if (result.length && /^\s/.test(result.at(-1))) result[result.length-1] += word
      else result.push(word)
      return
    }
    // A long identifier can differ only after the title's preview limit.
    if (word.length <= 13) result.push(word)
    else for (const {segment} of characters.segment(word)) result.push(segment)
  }
  for (const [index,part] of text.split(value).entries()) {
    if (!part) continue
    if (index % 2 || part.length === 1 || !part.trim()) append(part)
    else for (const {segment} of words.segment(part)) append(segment)
  }
  return result
}

// A short phrase moved between a deletion and an insertion reads better as
// one replacement. Do not join two independent replacements across e.g. “在”.
function joinEdits(last,gap,added) {
  if (!gap) return true
  if (gap.length > 4 || /[\n。！？]/.test(gap)) return false
  if (/^[，,]$/.test(gap)) return true
  const opposite = added ? last.newStart === last.newEnd : last.oldStart === last.oldEnd
  return opposite && compact(gap).length <= 2
}

// Trim matching ends before spending the edit budget. A rewrite falls back to
// one marked passage, without allocating a matrix for two 15,000-character texts.
function changes(a,b) {
  let start = 0, end = 0
  const limit = Math.min(a.length,b.length)
  while (start < limit && a[start] === b[start]) start++
  while (end < limit-start && a.at(-1-end) === b.at(-1-end)) end++
  const left = a.slice(start,a.length-end), right = b.slice(start,b.length-end)
  const parts = diffArrays(left,right,{maxEditLength:64})
  if (!parts) return [{oldStart:start,newStart:start,oldEnd:a.length-end,newEnd:b.length-end,bulk:true}]

  const ranges = []
  let oldStart = start, newStart = start
  for (const {added,removed,count} of parts) {
    const oldEnd = oldStart + (added ? 0 : count)
    const newEnd = newStart + (removed ? 0 : count)
    if (added || removed) {
      const last = ranges.at(-1)
      if (last && oldStart-last.oldEnd <= 2 && joinEdits(last,a.slice(last.oldEnd,oldStart).join(''),added)) {
        last.oldEnd = oldEnd
        last.newEnd = newEnd
      } else {
        ranges.push({oldStart,newStart,oldEnd,newEnd})
      }
    }
    oldStart = oldEnd
    newStart = newEnd
  }
  return ranges
}

function clip(text,limit) {
  if (text.length <= limit) return text
  let result = ''
  for (const {segment} of characters.segment(text)) {
    if (result.length + segment.length > limit-1) return result+'…'
    result += segment
  }
  return result
}

function describe({from,to},limit) {
  const phrase = text => clip(text.replace(/^[，,、]\s*(?=\S)/u,''),limit)
  if (!from) return '新增「'+phrase(to)+'」'
  if (!to) return '删除「'+phrase(from)+'」'
  return clip(from,limit)+' → '+clip(to,limit)
}

function mark(text) {
  if (!text) return ''
  if (!text.trim()) return '【'+text+'】'
  return text.replace(/^(\s*)([\s\S]*?\S)(\s*)$/u,'$1【$2】$3')
}

// Skip long unchanged runs before word segmentation. Keep some context for
// complete words and numbers, and cut only next to a grapheme boundary.
function context(text,length,tail) {
  if (length < 96) return 0
  const pos = tail ? text.length-length+24 : length-24
  const {index} = characters.segment(text).containing(pos)
  if (!tail) return index
  return text.length-index < length ? text.length-index : 0
}

function unchangedEnds(before,after) {
  const limit = Math.min(before.length,after.length)
  let start = 0, end = 0
  while (start < limit && before[start] === after[start]) start++
  while (end < limit-start && before.at(-1-end) === after.at(-1-end)) end++
  // Preserve a whole inserted/deleted list item, including its repeated prefix.
  if (start+end === limit) {
    const longer = before.length > after.length ? before : after
    const line = longer.lastIndexOf('\n',start-1)+1
    const next = line+longer.length-limit
    if (longer[next-1] === '\n' && longer.slice(line,start) === longer.slice(next,longer.length-end)) {
      return {start:line,end:limit-line}
    }
  }
  return {start:context(before,start,false),end:context(before,end,true)}
}

export function commentChanges(before,after) {
  const {start,end} = unchangedEnds(before,after)
  const a = tokens(before.slice(start,before.length-end))
  const b = tokens(after.slice(start,after.length-end))
  const edits = []
  let old = before.slice(0,start), current = old, i = 0, j = 0
  // Match the monitor's whitespace rule, but render both original layouts.
  const comparable = token => token.replace(/\s+/g,' ')
  for (const {oldStart,newStart,oldEnd,newEnd,bulk} of changes(a.map(comparable),b.map(comparable))) {
    const left = a.slice(oldStart,oldEnd).join(''), right = b.slice(newStart,newEnd).join('')
    const from = left && (compact(left) || '空格'), to = right && (compact(right) || '空格')
    const changed = from !== to
    if (changed) edits.push({from,to,bulk})
    old += a.slice(i,oldStart).join('') + (changed ? mark(left) : left)
    current += b.slice(j,newStart).join('') + (changed ? mark(right) : right)
    i = oldEnd
    j = newEnd
  }
  old += a.slice(i).join('') + before.slice(before.length-end)
  current += b.slice(j).join('') + after.slice(after.length-end)
  if (!edits.length) return {preview:'正文有变动',body:'修改前\n'+before+'\n\n修改后\n'+after}
  const count = edits.length
  const preview = describe(edits[0],13) + (count > 1 ? ' 等 '+count+' 处' : '')
  const lines = edits.slice(0,5).map(edit=>'• '+describe(edit,32))
  if (count > lines.length) lines.push('另有 '+(count-lines.length)+' 处，见下方标记')
  const heading = edits[0].bulk ? '大段改动' : count+' 处改动'
  return {preview,body:heading+'\n'+lines.join('\n')+'\n\n修改前\n'+old+'\n\n修改后\n'+current}
}
