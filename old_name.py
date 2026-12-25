def keep(x):
    return x + 1


def drop(n):
    return n / 4


def same():
    return "unchanged value"


class Store:
    def load(self):
        return [1, 2, 3]
