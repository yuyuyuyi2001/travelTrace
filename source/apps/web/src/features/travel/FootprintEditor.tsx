import { useState, type FormEvent } from 'react';
import {
  BUSINESS_DATE_YEAR_MAX,
  BUSINESS_DATE_YEAR_MIN,
  businessDateDisplay,
  type BusinessDate,
  type BusinessDatePrecision,
  type FootprintRecordDto,
  type FootprintStatus,
  type SaveManualFootprintInput,
} from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { useTravel } from './TravelProvider';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';

export interface FootprintEditorProps {
  readonly footprint: FootprintRecordDto;
  /** 保存成功回调（通常用于失效缓存）。 */
  readonly onSaved: () => void;
  /** 冲突后要求重新加载时回调。 */
  readonly onReload: () => void;
}

const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const PRIMARY =
  'self-start rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

const PRECISION_LABELS: Record<BusinessDatePrecision, string> = {
  day: '精确到日',
  month: '精确到月',
  year: '精确到年',
  unknown: '日期不详',
};

const EDITABLE_STATUSES = ['passed', 'visited', 'short-stay', 'long-stay'] as const;

function statusLabel(status: FootprintStatus): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

/**
 * 手动足迹编辑器：五状态 + 清手动、业务日期四精度、备注选填。
 * - 成功保存后才更新界面；失败保留输入可重试，409 明确提示重新加载。
 * - 清除手动标记不会删除旅行；已发布旅行仍会让城市保持点亮（下方有来源提示）。
 */
export function FootprintEditor({ footprint, onSaved, onReload }: FootprintEditorProps) {
  const { api, invalidateTravel } = useTravel();
  const [manualStatus, setManualStatus] = useState<FootprintStatus | ''>(footprint.manualStatus ?? '');
  const [precision, setPrecision] = useState<BusinessDatePrecision>(
    footprint.manualDate?.precision ?? 'unknown',
  );
  const [year, setYear] = useState(
    footprint.manualDate && footprint.manualDate.precision !== 'unknown'
      ? String(footprint.manualDate.year)
      : '',
  );
  const [month, setMonth] = useState(
    footprint.manualDate && (footprint.manualDate.precision === 'day' || footprint.manualDate.precision === 'month')
      ? String(footprint.manualDate.month)
      : '',
  );
  const [day, setDay] = useState(
    footprint.manualDate && footprint.manualDate.precision === 'day' ? String(footprint.manualDate.day) : '',
  );
  const [note, setNote] = useState(footprint.note ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  const buildDate = (): BusinessDate | { error: string } => {
    if (precision === 'unknown') {
      return { precision: 'unknown' };
    }
    const yearNumber = Number(year);
    if (!Number.isInteger(yearNumber) || yearNumber < BUSINESS_DATE_YEAR_MIN || yearNumber > BUSINESS_DATE_YEAR_MAX) {
      return { error: '请填写 1–9999 之间的年份。' };
    }
    if (precision === 'year') {
      return { precision: 'year', year: yearNumber };
    }
    const monthNumber = Number(month);
    if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
      return { error: '请填写 1–12 之间的月份。' };
    }
    if (precision === 'month') {
      return { precision: 'month', year: yearNumber, month: monthNumber };
    }
    const dayNumber = Number(day);
    if (!Number.isInteger(dayNumber) || dayNumber < 1 || dayNumber > 31) {
      return { error: '请填写 1–31 之间的日期。' };
    }
    return { precision: 'day', year: yearNumber, month: monthNumber, day: dayNumber };
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) {
      return;
    }
    setError(null);
    setConflict(false);
    setSaved(null);

    let manualDate: BusinessDate | undefined;
    if (manualStatus !== '') {
      const built = buildDate();
      if ('error' in built) {
        setError(built.error);
        return;
      }
      // 仅已知精度写入；unknown 不携带日期，服务端按“日期不详”处理。
      if (built.precision !== 'unknown') {
        manualDate = built;
      }
    }

    const trimmedNote = note.trim();
    const input: SaveManualFootprintInput = {
      city: {
        adcode: footprint.adcode,
        name: footprint.name,
        ...(footprint.provinceName ? { provinceName: footprint.provinceName } : {}),
      },
      manualStatus: manualStatus === '' ? null : manualStatus,
      expectedRevision: footprint.revision,
      ...(manualDate ? { manualDate } : {}),
      ...(trimmedNote ? { note: trimmedNote } : {}),
    };

    setSaving(true);
    try {
      await api.saveFootprint(input);
      invalidateTravel('cities', 'city', 'timeline', 'stats', 'photos');
      setSaved('已保存手动足迹。');
      onSaved();
    } catch (caught) {
      if (caught instanceof ContentApiError && caught.code === 'REVISION_CONFLICT') {
        setConflict(true);
        setError('内容已在别处更新，请重新加载后再修改。');
      } else {
        setError(caught instanceof ContentApiError ? caught.message : '保存失败，请重试。');
      }
    } finally {
      setSaving(false);
    }
  };

  const currentManual = footprint.manualStatus;
  const currentDate = footprint.manualDate ? businessDateDisplay(footprint.manualDate) : '未设置日期';

  return (
    <form className="flex flex-col gap-3" onSubmit={onSubmit} aria-label="手动足迹">
      <p className="text-xs text-ink-secondary">
        当前手动标记：{currentManual ? statusLabel(currentManual) : '未标记'} · 日期：{currentDate}
      </p>

      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">手动状态</span>
        <select
          className={FIELD}
          value={manualStatus}
          disabled={saving}
          onChange={(event) => setManualStatus(event.target.value as FootprintStatus | '')}
        >
          <option value="">清除手动标记</option>
          {EDITABLE_STATUSES.map((status) => (
            <option key={status} value={status}>
              {statusLabel(status)}
            </option>
          ))}
        </select>
      </label>

      {manualStatus !== '' ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-medium">日期精度</legend>
          <div className="flex flex-wrap gap-3">
            {(Object.keys(PRECISION_LABELS) as BusinessDatePrecision[]).map((value) => (
              <label key={value} className="flex items-center gap-1 text-sm">
                <input
                  type="radio"
                  name="precision"
                  value={value}
                  checked={precision === value}
                  disabled={saving}
                  onChange={() => setPrecision(value)}
                />
                {PRECISION_LABELS[value]}
              </label>
            ))}
          </div>
          {precision !== 'unknown' ? (
            <div className="flex flex-wrap gap-2">
              <label className="flex items-center gap-1 text-sm">
                年
                <input
                  type="number"
                  className={`${FIELD} w-24`}
                  value={year}
                  disabled={saving}
                  onChange={(event) => setYear(event.target.value)}
                  min={BUSINESS_DATE_YEAR_MIN}
                  max={BUSINESS_DATE_YEAR_MAX}
                />
              </label>
              {precision === 'month' || precision === 'day' ? (
                <label className="flex items-center gap-1 text-sm">
                  月
                  <input
                    type="number"
                    className={`${FIELD} w-20`}
                    value={month}
                    disabled={saving}
                    onChange={(event) => setMonth(event.target.value)}
                    min={1}
                    max={12}
                  />
                </label>
              ) : null}
              {precision === 'day' ? (
                <label className="flex items-center gap-1 text-sm">
                  日
                  <input
                    type="number"
                    className={`${FIELD} w-20`}
                    value={day}
                    disabled={saving}
                    onChange={(event) => setDay(event.target.value)}
                    min={1}
                    max={31}
                  />
                </label>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      ) : null}

      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">备注（选填）</span>
        <textarea
          className={`${FIELD} min-h-[72px]`}
          value={note}
          disabled={saving}
          maxLength={2000}
          onChange={(event) => setNote(event.target.value)}
          placeholder="例如：与家人的短途旅行"
        />
      </label>

      {footprint.sources.publishedVisitCount > 0 ? (
        <p className="text-xs text-ink-secondary">
          该城市有 {footprint.sources.publishedVisitCount} 次已发布旅行；即使清除手动标记，城市状态仍会依据旅行保持点亮。
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {conflict ? (
        <button type="button" className={SECONDARY} onClick={onReload}>
          重新加载
        </button>
      ) : null}
      {saved ? (
        <p role="status" className="text-sm text-ink-secondary">
          {saved}
        </p>
      ) : null}

      <button type="submit" className={PRIMARY} disabled={saving}>
        {saving ? '正在保存…' : '保存手动足迹'}
      </button>
    </form>
  );
}
