import threading

import unit

answers = []


def work(number):
    for turn in range(50):
        answers.append(unit.greet(f"{number}-{turn}", "."))


threads = [threading.Thread(target=work, args=(number,)) for number in range(8)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
print(len(answers))
print("\n".join(sorted(answers)))
