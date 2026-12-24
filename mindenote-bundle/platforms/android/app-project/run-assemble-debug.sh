#!/data/data/com.termux/files/usr/bin/bash
# Temporary helper - run: ./run-assemble-debug.sh
cd /data/data/com.termux/files/home/mindnote/mindenote-bundle/platforms/android/app-project || exit 1
./gradlew assembleDebug
exit $?
