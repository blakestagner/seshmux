'use client';
// Which model an agent starts on. Wrap it in a <label>.

import type { ProviderId } from '../../lib/client/types';
import { modelOptions, useModels } from '../../lib/client/models';
import Select from '../ui/Select/Select';

export type ModelSelectProps = {
  provider: ProviderId;
  value: string; // '' = CLI default
  onChange: (model: string) => void;
};

export default function ModelSelect({ provider, value, onChange }: ModelSelectProps) {
  return <Select options={modelOptions(useModels()[provider], value)} value={value} onChange={onChange} />;
}
