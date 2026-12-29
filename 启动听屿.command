#!/bin/zsh
cd "${0:A:h}" || exit 1
if ! curl --silent --fail http://127.0.0.1:4174/ | grep -q '听屿'; then
  (sleep 1; open http://127.0.0.1:4174/) &
  npm start
else
  open http://127.0.0.1:4174/
fi
