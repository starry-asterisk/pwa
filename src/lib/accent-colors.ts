export const accentColors = [
  { id: 'purple', label: '보라', color: '#7161e8' },
  { id: 'blue', label: '파랑', color: '#3168b7' },
  { id: 'teal', label: '청록', color: '#16726f' },
  { id: 'green', label: '초록', color: '#3f733f' },
  { id: 'rose', label: '장미', color: '#a74767' },
  { id: 'black', label: '검정', color: '#272727' },
  { id: 'gray', label: '회색', color: '#666666' },
  { id: 'white', label: '흰색', color: '#f7f7f7' },
] as const

export type AccentId = typeof accentColors[number]['id']
export const defaultAccentId = accentColors[0].id
