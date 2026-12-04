// Apply one planned item: archive chats, then delete the project only if every archive worked.
import { errText, isWithinCi } from './util.mjs'

// recheck(path) -> Promise<boolean>: the removal is still confirmed right now.
export async function applyItem(item, codex, recheck) {
  const done = { archived: [], deleted_projects: [], errors: [] }
  if (!(await recheck(item.path))) {
    done.errors.push('re-check before change failed: path exists again or Orca lists it; nothing changed')
    return done
  }
  for (const t of item.archive) {
    try {
      await codex.call('thread/archive', { threadId: t.id })
      done.archived.push(t.id)
    } catch (e) {
      done.errors.push(`archive ${t.id}: ${errText(e)}`)
    }
  }
  if (done.errors.length) return done // keep the project if any chat failed to archive
  if (item.delete_projects.length) {
    const live = await codex.threads(false)
    for (const p of item.delete_projects) {
      const still = live.filter((t) => isWithinCi(t.cwd, item.path) || t.project_id === p.id).map((t) => t.id)
      if (still.length) {
        done.errors.push(`project ${p.id} kept: unarchived chats ${JSON.stringify(still)}`)
        continue
      }
      try {
        await codex.call('project/delete', { projectId: p.id })
        done.deleted_projects.push(p.id)
      } catch (e) {
        done.errors.push(`delete project ${p.id}: ${errText(e)}`)
      }
    }
  }
  return done
}
