import type { ReactNode } from 'react'
import { EyeOff } from 'lucide-react'
import { desktopCopy } from '@/lib/desktopCopy'
import type {
  ManageAutomation,
  ManageContent,
  ManageDataType,
  ManageHidden,
  ManageSubtask,
  ManageTask
} from '@shared/manageSync'
import { EmptyLine } from './Section'
import { manageTime } from './manageCopyText'

function Badge({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] text-ink-secondary">{children}</span>
}

function doneText({ done }: ManageSubtask): string {
  if (done === undefined) return desktopCopy('状态未知', 'Unknown')
  return done ? desktopCopy('已完成', 'Done') : desktopCopy('未完成', 'Open')
}

function TaskRow({ task }: { task: ManageTask }) {
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 font-medium break-words text-ink">{task.title}</span>
        <Badge>{doneText(task)}</Badge>
      </div>
      {task.updatedAtMs !== undefined && (
        <p className="mt-0.5 text-[11px] text-ink-muted">{manageTime(task.updatedAtMs)}</p>
      )}
      {task.subtasks && task.subtasks.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1 border-l border-line pl-2.5 text-[12px] text-ink-secondary">
          {task.subtasks.map((sub, index) => (
            <li key={index} className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words">{sub.title}</span>
              <span className="shrink-0 text-[11px] text-ink-muted">{doneText(sub)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function AutomationRow({ item }: { item: ManageAutomation }) {
  const kind = item.kind === 'routine' ? desktopCopy('例程', 'Routine') : desktopCopy('定时任务', 'Scheduled task')
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 font-medium break-words text-ink">{item.name}</span>
        <Badge>
          {item.enabled === undefined
            ? desktopCopy('状态未知', 'Unknown')
            : item.enabled ? desktopCopy('已启用', 'On') : desktopCopy('已暂停', 'Paused')}
        </Badge>
      </div>
      <p className="mt-0.5 text-[11px] break-words text-ink-muted">
        {[kind, item.schedule].filter(Boolean).join(' · ')}
        {item.nextRunAtMs !== undefined &&
          ` · ${desktopCopy('下次 {0}', 'next {0}', [manageTime(item.nextRunAtMs)])}`}
      </p>
    </>
  )
}

const isHidden = (item: object): item is ManageHidden => 'hidden' in item

/** The same rows for the page and for the preview on the Mac, so that both show what is shared. */
export function ManageItemList({ type, content }: { type: ManageDataType; content: ManageContent }) {
  if (content.items.length === 0 && !content.truncated && !content.incomplete) {
    return (
      <EmptyLine>
        {type === 'tasks' ? desktopCopy('暂无任务', 'No tasks') : desktopCopy('暂无自动化或例程', 'No automations or routines')}
      </EmptyLine>
    )
  }
  return (
    <>
      <ul className="flex flex-col gap-1.5" data-testid={`manage-list-${type}`}>
        {content.items.map((item, index) => (
          <li key={index} className="rounded-lg border border-line bg-surface p-2.5 text-[13px]">
            {isHidden(item) ? (
              <span className="flex items-center gap-1.5 text-[12px] text-ink-muted">
                <EyeOff className="size-3.5 shrink-0" aria-hidden />
                {desktopCopy('这一项可能含有密钥，没有同步。', 'This entry may contain a key and was not synced.')}
              </span>
            ) : type === 'tasks' ? (
              <TaskRow task={item as ManageTask} />
            ) : (
              <AutomationRow item={item as ManageAutomation} />
            )}
          </li>
        ))}
      </ul>
      {(content.truncated || content.incomplete) && (
        <p className="mt-2 text-[12px] text-ink-muted">
          {desktopCopy('内容较多，这里没有全部显示。', 'There are more entries than shown here.')}
        </p>
      )}
    </>
  )
}
