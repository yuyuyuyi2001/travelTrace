import { useEffect, useId, useRef, useState } from 'react';
import {
  BUSINESS_DATE_YEAR_MAX,
  BUSINESS_DATE_YEAR_MIN,
  daysInMonth,
  type BusinessDate,
  type BusinessDatePrecision,
} from '@mytravel/shared';

/**
 * 业务日期输入：独立处理开始 / 结束 / 手动日期。
 *
 * 约定：
 * - 公共 props 固定为 `{label, value, onChange, disabled?}`；`value` 永远是合法 shared `BusinessDate`。
 * - 内部用临时 string 保存年/月/日输入。输入空白时保留临时态，**不**把空值变成 1970 / 当前年。
 * - 只有能构成合法日期时才 `onChange`；否则保持外部值不变并给出提示。
 * - 业务日期不带时区，仅按 precision 决定展示的年/月/日数字。
 */
export interface DateFieldsProps {
  readonly label: string;
  readonly value: BusinessDate;
  readonly onChange: (value: BusinessDate) => void;
  readonly disabled?: boolean;
}

const PRECISION_LABELS: Record<BusinessDatePrecision, string> = {
  day: '精确到日',
  month: '只知月份',
  year: '只知年份',
  unknown: '日期不详',
};

const PRECISION_ORDER: readonly BusinessDatePrecision[] = ['day', 'month', 'year', 'unknown'];

const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

type Message = { readonly tone: 'hint' | 'error'; readonly text: string } | null;

function yearText(value: BusinessDate): string {
  return value.precision === 'unknown' ? '' : String(value.year);
}

function monthText(value: BusinessDate): string {
  return value.precision === 'day' || value.precision === 'month' ? String(value.month) : '';
}

function dayText(value: BusinessDate): string {
  return value.precision === 'day' ? String(value.day) : '';
}

export function DateFields({ label, value, onChange, disabled }: DateFieldsProps) {
  const fieldId = useId();
  const [precision, setPrecision] = useState<BusinessDatePrecision>(value.precision);
  const [year, setYear] = useState(() => yearText(value));
  const [month, setMonth] = useState(() => monthText(value));
  const [day, setDay] = useState(() => dayText(value));
  const [message, setMessage] = useState<Message>(null);
  // 记录最近一次由本组件发出的值，避免外部回声把用户输入重置。
  const lastEmittedRef = useRef<string>(JSON.stringify(value));

  useEffect(() => {
    const serialized = JSON.stringify(value);
    if (serialized === lastEmittedRef.current) {
      return;
    }
    lastEmittedRef.current = serialized;
    setPrecision(value.precision);
    setYear(yearText(value));
    setMonth(monthText(value));
    setDay(dayText(value));
    setMessage(null);
  }, [value]);

  const emit = (next: BusinessDate) => {
    lastEmittedRef.current = JSON.stringify(next);
    onChange(next);
  };

  /** 依据当前精度与临时输入构建日期；仅合法时向上抛出。 */
  const buildAndEmit = (
    nextPrecision: BusinessDatePrecision,
    y: string,
    m: string,
    d: string,
  ) => {
    if (nextPrecision === 'unknown') {
      setMessage(null);
      emit({ precision: 'unknown' });
      return;
    }

    if (y.trim() === '') {
      setMessage({ tone: 'hint', text: '请补充年份。' });
      return;
    }
    const yearNumber = Number(y);
    if (!Number.isInteger(yearNumber) || yearNumber < BUSINESS_DATE_YEAR_MIN || yearNumber > BUSINESS_DATE_YEAR_MAX) {
      setMessage({ tone: 'error', text: `年份需在 ${BUSINESS_DATE_YEAR_MIN}–${BUSINESS_DATE_YEAR_MAX} 之间。` });
      return;
    }
    if (nextPrecision === 'year') {
      setMessage(null);
      emit({ precision: 'year', year: yearNumber });
      return;
    }

    if (m.trim() === '') {
      setMessage({ tone: 'hint', text: '请补充月份。' });
      return;
    }
    const monthNumber = Number(m);
    if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
      setMessage({ tone: 'error', text: '月份需在 1–12 之间。' });
      return;
    }
    if (nextPrecision === 'month') {
      setMessage(null);
      emit({ precision: 'month', year: yearNumber, month: monthNumber });
      return;
    }

    if (d.trim() === '') {
      setMessage({ tone: 'hint', text: '请补充日期。' });
      return;
    }
    const dayNumber = Number(d);
    if (!Number.isInteger(dayNumber) || dayNumber < 1 || dayNumber > 31) {
      setMessage({ tone: 'error', text: '日期需在 1–31 之间。' });
      return;
    }
    if (dayNumber > daysInMonth(yearNumber, monthNumber)) {
      setMessage({ tone: 'error', text: '该日期在该月不存在。' });
      return;
    }
    setMessage(null);
    emit({ precision: 'day', year: yearNumber, month: monthNumber, day: dayNumber });
  };

  const onPrecisionChange = (next: BusinessDatePrecision) => {
    setPrecision(next);
    buildAndEmit(next, year, month, day);
  };

  const invalidYear = message?.tone === 'error' && message.text.includes('年份');
  const invalidMonth = message?.tone === 'error' && message.text.includes('月份');
  const invalidDay = message?.tone === 'error' && (message.text.includes('日期') || message.text.includes('该月'));

  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="text-sm font-medium text-ink">{label}</legend>

      <div className="flex flex-wrap gap-3">
        {PRECISION_ORDER.map((option) => (
          <label key={option} className="flex items-center gap-1 text-sm text-ink">
            <input
              type="radio"
              name={`${fieldId}-precision`}
              value={option}
              checked={precision === option}
              disabled={disabled}
              onChange={() => onPrecisionChange(option)}
            />
            {PRECISION_LABELS[option]}
          </label>
        ))}
      </div>

      {precision !== 'unknown' ? (
        <div className="flex flex-wrap gap-2">
          <label className="flex items-center gap-1 text-sm text-ink">
            年
            <input
              type="number"
              inputMode="numeric"
              className={`${FIELD} w-24`}
              value={year}
              disabled={disabled}
              min={BUSINESS_DATE_YEAR_MIN}
              max={BUSINESS_DATE_YEAR_MAX}
              aria-label={`${label}的年份`}
              aria-invalid={invalidYear}
              onChange={(event) => {
                const next = event.target.value;
                setYear(next);
                buildAndEmit(precision, next, month, day);
              }}
            />
          </label>
          {precision === 'month' || precision === 'day' ? (
            <label className="flex items-center gap-1 text-sm text-ink">
              月
              <input
                type="number"
                inputMode="numeric"
                className={`${FIELD} w-20`}
                value={month}
                disabled={disabled}
                min={1}
                max={12}
                aria-label={`${label}的月份`}
                aria-invalid={invalidMonth}
                onChange={(event) => {
                  const next = event.target.value;
                  setMonth(next);
                  buildAndEmit(precision, year, next, day);
                }}
              />
            </label>
          ) : null}
          {precision === 'day' ? (
            <label className="flex items-center gap-1 text-sm text-ink">
              日
              <input
                type="number"
                inputMode="numeric"
                className={`${FIELD} w-20`}
                value={day}
                disabled={disabled}
                min={1}
                max={31}
                aria-label={`${label}的日期`}
                aria-invalid={invalidDay}
                onChange={(event) => {
                  const next = event.target.value;
                  setDay(next);
                  buildAndEmit(precision, year, month, next);
                }}
              />
            </label>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-ink-secondary">该日期将按「日期不详」保存，不会被补成某年某月某日。</p>
      )}

      {message ? (
        <p
          className={`text-xs ${message.tone === 'error' ? 'text-danger' : 'text-ink-secondary'}`}
          role={message.tone === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      ) : null}
    </fieldset>
  );
}
