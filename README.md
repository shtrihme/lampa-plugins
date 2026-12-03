# lampa-plugins

Плагины для [Lampa](https://github.com/yumata/lampa-source). Репо служит хостингом для GitHub Pages: файлы публикуются сюда автоматически, разработка ведётся в другом месте.

## lampa_ha.js

Открывает карточки в Lampa по командам из Home Assistant (например, голосом через Алису). Команды приходят через топик [ntfy](https://ntfy.sh).

Установка: «Настройки» → «Расширения» → «Добавить плагин»:

```
https://shtrihme.github.io/lampa-plugins/lampa_ha.js?topic=<имя топика>
```

Топик можно задать и потом: «Настройки» → «Алиса / HA».
