export type PreviewType =
  | 'Full'
  | 'ForwardHorizontal'
  | 'ForwardVertical'
  | 'BackwardHorizontal'
  | 'BackwardVertical'
  | 'DuplicateTop'
  | 'DuplicateLeft'
  | 'DuplicateBottom'
  | 'DuplicateRight'
  | 'DuplicateHorizontal'
  | 'DuplicateVertical'
  | 'Checkered'
  | 'CheckeredInverse';

export interface ParamSchema {
  kind: 'param';
  index: number;
  type: 'int' | 'float' | 'bool' | 'choice' | 'rgb' | 'rgba' | 'point' | 'text' | 'button' | 'value' | 'folder' | 'file' | 'file_in' | 'file_out';
  name: string;
  visibility: number;
  propagation?: '+' | '-' | '*';
  randomizable: boolean;
  responsivity: number;
  default: any;
  min?: number;
  max?: number;
  items?: string[];
  multiline?: boolean;
  removable?: boolean;
  color?: [number, number, number];
  alpha?: number;
  radius?: number;
  keepOpacityWhenSelected?: boolean;
}

export interface UIWidget {
  kind: 'ui';
  type: 'note' | 'separator' | 'link';
  html?: string;
  name?: string;
  href?: string;
  visibility?: number;
}

export type FilterWidget = ParamSchema | UIWidget;

export interface GmicFilter {
  id: string;
  slug: string;
  index: number;
  name: string;
  category: string;
  command: string;
  previewCommand: string;
  hasPreview: boolean;
  zoomFactor: number;
  previewAccuracy: number;
  thumbnail: string | null;
  widgets: FilterWidget[];
  paramCount: number;
}

export interface FilterCategory {
  name: string;
  filters: GmicFilter[];
}

export interface LayerItem {
  id: string;
  name: string;
  width: number;
  height: number;
  url: string;
  selected: boolean;
  sampleId?: string;
}

export interface DefaultImage {
  id: string;
  name: string;
  width: number;
  height: number;
  url: string;
}

export interface OutputImage {
  name: string;
  url: string;
}

export type ApplyMode = 'download' | 'replace' | 'new_layer';
