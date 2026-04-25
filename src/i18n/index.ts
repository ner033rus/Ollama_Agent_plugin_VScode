export type UILocale = 'en' | 'ru';

export interface UiStrings {
  chatPlaceholder: string;
  send: string;
  stop: string;
  newChat: string;
  model: string;
  modelsLoadError: string;
  waitingOllama: string;
  noModel: string;
  ollamaServer: string;
  connect: string;
  connecting: string;
  connected: string;
  connectFailed: string;
  urlPlaceholder: string;
  selectModelHint: string;
  settingsAria: string;
  appTitle: string;
  thinkingSummary: string;
  thinkToggle: string;
  tokensSession: string;
  tokensLast: string;
  tokensPrompt: string;
  tokensGen: string;
  tokensTotal: string;
  tokensContext: string;
  contextUsage: string;
  modelContextAria: string;
  newChatTab: string;
  tabCloseAria: string;
}

const en: UiStrings = {
  chatPlaceholder: 'Message…',
  send: 'Send',
  stop: 'Stop',
  newChat: 'New chat',
  model: 'Model',
  modelsLoadError: 'Could not reach Ollama. Check URL and firewall.',
  waitingOllama: 'Waiting for Ollama…',
  noModel: 'Select a model or set openide.ollama.model',
  ollamaServer: 'Ollama',
  connect: 'Connect',
  connecting: 'Connecting…',
  connected: 'Connected',
  connectFailed: 'Could not connect',
  urlPlaceholder: 'http://IP:11434',
  selectModelHint: '— connect to list models —',
  settingsAria: 'Settings',
  appTitle: 'OpenPN',
  thinkingSummary: 'Thinking',
  thinkToggle: 'Show model thinking (if supported)',
  tokensSession: 'Session',
  tokensLast: 'Last reply',
  tokensPrompt: 'prompt',
  tokensGen: 'gen',
  tokensTotal: 'total',
  tokensContext: 'Context',
  contextUsage: 'Context window: {pct}% used',
  modelContextAria: 'Max context: {label} ({tokens} tokens)',
  newChatTab: 'New chat',
  tabCloseAria: 'Close tab',
};

const ru: UiStrings = {
  chatPlaceholder: 'Сообщение…',
  send: 'Отправить',
  stop: 'Стоп',
  newChat: 'Новый чат',
  model: 'Модель',
  modelsLoadError: 'Нет доступа к Ollama. Проверьте URL и сеть.',
  waitingOllama: 'Ожидание Ollama…',
  noModel: 'Выберите модель или укажите openide.ollama.model',
  ollamaServer: 'Ollama',
  connect: 'Подключить',
  connecting: 'Подключение…',
  connected: 'Подключено',
  connectFailed: 'Нет подключения',
  urlPlaceholder: 'http://IP:11434',
  selectModelHint: '— подключитесь, чтобы увидеть модели —',
  settingsAria: 'Настройки',
  appTitle: 'OpenPN',
  thinkingSummary: 'Размышление',
  thinkToggle: 'Показывать ход мыслей модели (если поддерживается)',
  tokensSession: 'Сессия',
  tokensLast: 'Последний ответ',
  tokensPrompt: 'промпт',
  tokensGen: 'ген',
  tokensTotal: 'всего',
  tokensContext: 'Контекст',
  contextUsage: 'Окно контекста: {pct}% использовано',
  modelContextAria: 'Макс. контекст: {label} ({tokens} ток.)',
  newChatTab: 'Новый чат',
  tabCloseAria: 'Закрыть вкладку',
};

export function getUiStrings(locale: UILocale): UiStrings {
  return locale === 'ru' ? ru : en;
}
